// Session-bound capability, never accepted from HTTP input or document $locals.
const contexts = new WeakMap();
export function employeeWriteContext(session) {
  const context = session && contexts.get(session);
  if (!context || !session.inTransaction()) throw new Error("Employee writes require executeHrOperation and a MongoDB transaction");
  return context;
}
export async function withEmployeeWriteContext(session, context, execute) {
  assertHrActor(context?.scope);
  if (!session?.inTransaction() || contexts.has(session)) throw new Error("Invalid employee transaction boundary");
  contexts.set(session, { ...context, session });
  try { return await execute(contexts.get(session)); }
  finally { contexts.delete(session); }
}
import { assertHrActor } from "./hrAccess.service.js";

