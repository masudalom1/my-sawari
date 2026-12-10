// Internal Mongo transport only. Reconstruct exactly the positive projection
// before calling existing reporting code; no monetary/date computations here.
function layoutFor(Model, select) {
  const projection = { _id: 1 };
  const root = { children: new Map() };
  for (const field of ["_id", ...select.trim().split(/\s+/)]) {
    if (!field || field.startsWith("-")) throw new Error("Packed reads require a positive projection");
    projection[field] = 1;
    let node = root, path = "";
    for (const key of field.split(".")) {
      path = path ? `${path}.${key}` : key;
      if (!node.children.has(key)) node.children.set(key, {
        children: new Map(), array: Model.schema.path(path)?.instance === "Array",
      });
      node = node.children.get(key);
    }
    node.leaf = true;
  }
  const validate = (node) => {
    if (node.children.size > 52) throw new Error("Packed projection exceeds the exact mask range");
    for (const child of node.children.values()) validate(child);
    // Small projected subdocuments (for example { amount }) are cheaper in
    // their original BSON representation than in a tuple wrapper.
    const keys = [...node.children.keys()];
    const saving = keys.reduce((n, key, i) => n + Buffer.byteLength(key) - String(i).length, 0);
    node.opaque = !!node.leaf || saving <= 20;
  };
  validate(root);
  return { root, projection };
}

function packObject(value, node, depth) {
  const entries = [...node.children];
  return {
    v: entries.map(([key, child]) => packValue(`${value}.${key}`, child, depth + 1)),
    m: { $add: entries.map(([key], index) => ({
      $cond: [{ $eq: [{ $type: `${value}.${key}` }, "missing"] }, 0, 2 ** index],
    })) },
  };
}

function packValue(value, node, depth) {
  if (node.opaque) return value;
  const objectOrRaw = (expression) => ({ $cond: [
    { $eq: [{ $type: expression }, "object"] },
    packObject(expression, node, depth), { r: expression },
  ] });
  if (!node.array) return objectOrRaw(value);
  const variable = `packed${depth}`;
  return { $cond: [
    { $isArray: value },
    { a: { $map: { input: value, as: variable, in: objectOrRaw(`$$${variable}`) } } },
    objectOrRaw(value),
  ] };
}

function unpack(value, node) {
  if (node.opaque) return value;
  if (Object.hasOwn(value, "r")) return value.r;
  if (Object.hasOwn(value, "a")) return value.a.map(entry => unpack(entry, node));
  const result = {}, mask = Number(value.m);
  [...node.children].forEach(([key, child], index) => {
    if (Math.floor(mask / (2 ** index)) % 2) result[key] = unpack(value.v[index], child);
  });
  return result;
}

export function packedPipeline(Model, filter, { select, sort } = {}) {
  const { root, projection } = layoutFor(Model, select);
  // Aggregate does not apply Mongoose query casting automatically.
  const match = Model.find(filter).cast();
  return {
    pipeline: [
      { $match: match },
      ...(sort ? [{ $sort: sort }] : []),
      { $project: projection },
      ...(!root.opaque ? [{ $project: { _id: 0, ...packObject("$$ROOT", root, 0) } }] : []),
    ],
    decode: value => root.opaque ? value : unpack(value, root),
  };
}

export async function* packedBatches(Model, filter, options) {
  // Preserve query-based authorization/transform plugins if one is added to a
  // model later. Unknown middleware APIs also fall back to the ordinary read.
  const middleware = Model.schema?.s?.hooks;
  const hooks = [middleware, Model._middleware].filter(Boolean);
  if (Model.db.readyState !== 1 || !middleware || hooks.some(hook => typeof hook.hasHooks !== "function" ||
      hook.hasHooks("find") || hook.hasHooks("aggregate"))) {
    let query = Model.find(filter).select(options.select);
    if (options.sort) query = query.sort(options.sort);
    if (options.batchSize) query = query.batchSize(options.batchSize);
    if (options.signal) query = query.setOptions({ signal: options.signal });
    const values = await query.lean();
    for (let i = 0; i < values.length; i += options.batchSize || 1000) {
      yield values.slice(i, i + (options.batchSize || 1000));
    }
    return;
  }
  const { pipeline, decode } = packedPipeline(Model, filter, options);
  const batchSize = options.batchSize || 1000;
  // Drain the driver's buffered batch synchronously. A per-document Mongoose
  // cursor plus an async generator creates thousands of unnecessary promises.
  const cursor = await Model.collection.aggregate(pipeline, {
    allowDiskUse: true, batchSize, ...(options.signal ? { signal: options.signal } : {}),
  });
  try {
    while (await cursor.hasNext()) {
      const batch = cursor.readBufferedDocuments(batchSize);
      if (!batch.length) batch.push(await cursor.next());
      yield batch.map(decode);
    }
  } finally {
    await cursor.close();
  }
}

export async function packedFind(Model, filter, options) {
  const values = [];
  for await (const batch of packedBatches(Model, filter, options)) values.push(...batch);
  if (options.populate) {
    const populate = (Array.isArray(options.populate) ? options.populate : [options.populate])
      .map(option => ({ ...option, options: { ...option.options, lean: true } }));
    await Model.populate(values, populate);
  }
  return values;
}
