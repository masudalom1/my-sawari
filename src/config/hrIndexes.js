// Shared HR records: explicit reviewed DDL only; no company collection or binding.
// Shared HR dataset only. Additive deployment requires duplicate preflight and
// a reviewed plan; application startup never creates or drops these indexes.
export const HR_FOUNDATION_INDEXES = Object.freeze([
  {
    "collection": "hrOperations",
    "name": "hr_shared_operation_idempotency",
    "key": {
      "actor": 1,
      "commandNamespace": 1,
      "idempotencyKey": 1
    },
    "unique": true
  },
  {
    "collection": "hrOperations",
    "name": "hr_shared_operation_actor_history",
    "key": {
      "actor": 1,
      "createdAt": -1,
      "_id": -1
    }
  },
  {
    "collection": "employeeAuditLogs",
    "name": "hr_shared_audit_entity",
    "key": {
      "entityType": 1,
      "entityId": 1,
      "createdAt": -1,
      "_id": -1
    }
  },
  {
    "collection": "employeeAuditLogs",
    "name": "hr_shared_audit_actor",
    "key": {
      "actor": 1,
      "createdAt": -1,
      "_id": -1
    }
  }
]);
export const HR_EMPLOYEE_INDEXES = Object.freeze([
  {
    "collection": "employees",
    "name": "hr_shared_employee_code_unique",
    "key": {
      "employeeCode": 1
    },
    "unique": true
  },
  {
    "collection": "employees",
    "name": "hr_shared_employee_user_unique",
    "key": {
      "userId": 1
    },
    "unique": true,
    "partialFilterExpression": {
      "userId": {
        "$type": "objectId"
      }
    }
  },
  {
    "collection": "employees",
    "name": "hr_shared_employee_directory",
    "key": {
      "employmentStatus": 1,
      "fullName": 1,
      "_id": 1
    }
  },
  {
    "collection": "employees",
    "name": "hr_shared_employee_manager",
    "key": {
      "reportingManager": 1,
      "_id": 1
    }
  },
  {
    "collection": "employees",
    "name": "hr_shared_employee_department",
    "key": {
      "department": 1,
      "employeeCode": 1
    }
  },
  {
    "collection": "employees",
    "name": "hr_shared_employee_role",
    "key": {
      "role": 1,
      "employeeCode": 1
    }
  },
  {
    "collection": "employees",
    "name": "hr_shared_employee_status_code",
    "key": {
      "employmentStatus": 1,
      "employeeCode": 1
    }
  },
  {
    "collection": "employees",
    "name": "hr_shared_employee_joining",
    "key": {
      "joiningDate": 1,
      "employeeCode": 1
    }
  },
  {
    "collection": "employees",
    "name": "hr_shared_employee_search_name",
    "key": {
      "searchName": 1
    }
  },
  {
    "collection": "employees",
    "name": "hr_shared_employee_search_mobile",
    "key": {
      "mobileNumber": 1
    }
  },
  {
    "collection": "employees",
    "name": "hr_shared_employee_search_email",
    "key": {
      "email": 1
    }
  },
  {
    "collection": "employeeAttendance",
    "name": "hr_shared_attendance_day_unique",
    "key": {
      "employeeId": 1,
      "localDate": 1
    },
    "unique": true
  },
  {
    "collection": "employeeAttendance",
    "name": "hr_shared_attendance_calendar",
    "key": {
      "localDate": 1,
      "status": 1,
      "employeeId": 1
    }
  },
  {
    "collection": "employeeAttendanceRevisions",
    "name": "hr_shared_attendance_revision_history",
    "key": {
      "attendanceId": 1,
      "createdAt": -1,
      "_id": -1
    }
  },
  {
    "collection": "employeeSalaryStructures",
    "name": "hr_shared_salary_revision_unique",
    "key": {
      "employeeId": 1,
      "revision": 1
    },
    "unique": true
  },
  {
    "collection": "employeeSalaryStructures",
    "name": "hr_shared_salary_effective_unique",
    "key": {
      "employeeId": 1,
      "effectiveFrom": 1
    },
    "unique": true,
    "partialFilterExpression": {
      "status": "approved"
    }
  },
  {
    "collection": "employeeAdvances",
    "name": "hr_shared_advance_history",
    "key": {
      "employeeId": 1,
      "createdAt": -1,
      "_id": -1
    }
  },
  {
    "collection": "employeeAdvances",
    "name": "hr_shared_advance_approval",
    "key": {
      "approvalStatus": 1,
      "createdAt": -1,
      "_id": -1
    }
  },
  {
    "collection": "employeeAdjustments",
    "name": "hr_shared_adjustment_period",
    "key": {
      "employeeId": 1,
      "payrollPeriod": 1,
      "approvalStatus": 1
    }
  },
  {
    "collection": "employeePayrolls",
    "name": "hr_shared_payroll_month_unique",
    "key": {
      "employeeId": 1,
      "payrollPeriod": 1
    },
    "unique": true
  },
  {
    "collection": "employeePayrolls",
    "name": "hr_shared_payroll_processing",
    "key": {
      "payrollPeriod": 1,
      "status": 1,
      "_id": 1
    }
  },
  {
    "collection": "employeePayrolls",
    "name": "hr_shared_payroll_due",
    "key": {
      "status": 1,
      "dueDate": 1,
      "_id": 1
    }
  },
  {
    "collection": "employeePayrolls",
    "name": "hr_shared_payroll_advance_history",
    "key": {
      "employeeId": 1,
      "recoveries.advanceId": 1,
      "status": 1,
      "postedAt": -1,
      "_id": -1
    }
  },
  {
    "collection": "employeePayments",
    "name": "hr_shared_payment_operation_unique",
    "key": {
      "operationId": 1
    },
    "unique": true
  },
  {
    "collection": "employeePayments",
    "name": "hr_shared_payment_employee_history",
    "key": {
      "employeeId": 1,
      "paidAt": -1,
      "_id": -1
    }
  },
  {
    "collection": "employeePayments",
    "name": "hr_shared_payment_payroll_history",
    "key": {
      "payrollId": 1,
      "paidAt": -1,
      "_id": -1
    }
  },
  {
    "collection": "employeePayments",
    "name": "hr_shared_payment_advance_history",
    "key": {
      "advanceId": 1,
      "paidAt": -1,
      "_id": -1
    }
  },
  {
    "collection": "employeePayments",
    "name": "hr_shared_payment_reversal_unique",
    "key": {
      "reversesPaymentId": 1
    },
    "unique": true,
    "partialFilterExpression": {
      "reversesPaymentId": {
        "$type": "objectId"
      }
    }
  },
  {
    "collection": "employeePayments",
    "name": "hr_shared_payment_source_unique",
    "key": {
      "cashMovement.source": 1,
      "cashMovement.reference": 1
    },
    "unique": true
  },
  {
    "collection": "employeePayrollSettings",
    "name": "hr_shared_settings_revision_unique",
    "key": {
      "revision": 1
    },
    "unique": true
  },
  {
    "collection": "employeePayrollSettings",
    "name": "hr_shared_settings_effective_unique",
    "key": {
      "effectiveFrom": 1
    },
    "unique": true,
    "partialFilterExpression": {
      "status": "approved"
    }
  },
  {
    "collection": "employeeAdvances",
    "name": "hr_shared_advance_all_history",
    "key": {
      "createdAt": -1,
      "_id": -1
    }
  },
  {
    "collection": "employeePayments",
    "name": "hr_shared_advance_disbursement_once",
    "key": {
      "advanceId": 1
    },
    "unique": true,
    "partialFilterExpression": {
      "kind": "advance_disbursement",
      "contractVersion": 2,
      "reversesPaymentId": null
    }
  }
]);
export const HR_ADJUSTMENT_INDEXES = Object.freeze([
  {
    "collection": "employeeAdjustments",
    "name": "hr_shared_adjustment_all_history",
    "key": {
      "createdAt": -1,
      "_id": -1
    }
  },
  {
    "collection": "employeeAdjustments",
    "name": "hr_shared_adjustment_all_period",
    "key": {
      "payrollPeriod": 1,
      "approvalStatus": 1,
      "createdAt": -1,
      "_id": -1
    }
  },
  {
    "collection": "employeeAdjustments",
    "name": "hr_shared_adjustment_reversal_once",
    "key": {
      "reversesAdjustmentId": 1
    },
    "unique": true,
    "partialFilterExpression": {
      "contractVersion": 2,
      "entryType": "reversal",
      "approvalStatus": "approved"
    }
  },
  {
    "collection": "employeePayrolls",
    "name": "hr_shared_payroll_adjustment_history",
    "key": {
      "employeeId": 1,
      "adjustments.adjustmentId": 1,
      "status": 1
    }
  }
]);
export const HR_PAYROLL_ENGINE_INDEXES = Object.freeze([
  {
    "collection": "employeeStatutoryAssessments",
    "name": "hr_shared_statutory_revision_unique",
    "key": {
      "employeeId": 1,
      "payrollPeriod": 1,
      "code": 1,
      "revision": -1
    },
    "unique": true
  },
  {
    "collection": "employeeStatutoryAssessments",
    "name": "hr_shared_statutory_draft_unique",
    "key": {
      "employeeId": 1,
      "payrollPeriod": 1,
      "code": 1
    },
    "unique": true,
    "partialFilterExpression": {
      "status": "draft"
    }
  },
  {
    "collection": "employeePayrolls",
    "name": "hr_shared_payroll_engine_drafts",
    "key": {
      "calculationVersion": 1,
      "status": 1,
      "calculationInvalidation.reason": 1,
      "payrollPeriod": 1
    }
  }
]);
export const HR_PAYROLL_WORKFLOW_INDEXES = Object.freeze([
  {
    "collection": "employeeAdjustments",
    "name": "hr_shared_adjustment_payroll_correction",
    "key": {
      "correctsPayrollId": 1,
      "createdAt": -1,
      "_id": -1
    }
  }
]);
export const HR_ALL_INDEXES = Object.freeze([...HR_FOUNDATION_INDEXES, ...HR_EMPLOYEE_INDEXES, ...HR_ADJUSTMENT_INDEXES, ...HR_PAYROLL_ENGINE_INDEXES, ...HR_PAYROLL_WORKFLOW_INDEXES]);
// No speculative indexes for unimplemented models. Preserve the report field
// for existing tooling; a future model must define its real shared invariants.
export const HR_FUTURE_INDEX_REQUIREMENTS = Object.freeze([]);

const ownershipPath = path => path.split(".").some(part => /^(?:company(?:Id|Scope|Binding|UserBinding)?|verifiedCompany)$/i.test(part));
export function hrIndexHasCompanyDependency(definition) {
  const inspect = value => {
    if (Array.isArray(value)) return value.some(inspect);
    if (value && typeof value === "object") {
      return Object.entries(value).some(([key, child]) => (!key.startsWith("$") && ownershipPath(key)) || inspect(child));
    }
    return typeof value === "string" && value.startsWith("$") && ownershipPath(value.replace(/^\$+/, ""));
  };
  return inspect(definition.key) || inspect(definition.partialFilterExpression);
}
export function assertHrIndexDefinition(schema, definition) {
  if (hrIndexHasCompanyDependency(definition)) throw new TypeError("HR indexes cannot depend on company ownership");
  for (const path of Object.keys(definition.key)) {
    if (!schema.path(path)) throw new TypeError(`HR index references an undeclared schema path: ${path}`);
  }
}

export function registerHrIndexes(schema, collection) {
  for (const { collection: owner, key, ...options } of HR_ALL_INDEXES) {
    if (owner === collection) {
      assertHrIndexDefinition(schema, { key, ...options });
      schema.index(key, options);
    }
  }
}

const canonical = value => JSON.stringify(value && typeof value === "object" && !Array.isArray(value)
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, JSON.parse(canonical(value[key]))])) : value);

export function matchesHrIndex(required, installed) {
  // Key order is significant for compound indexes; option object order is not.
  return JSON.stringify(required.key) === JSON.stringify(installed.key) &&
    Boolean(required.unique) === Boolean(installed.unique) && !installed.sparse && !installed.hidden && !installed.prepareUnique &&
    !installed.collation && installed.expireAfterSeconds === undefined &&
    canonical(required.partialFilterExpression || {}) === canonical(installed.partialFilterExpression || {});
}

export function planHrIndexes(inventory = {}, definitions = HR_FOUNDATION_INDEXES) {
  return definitions.map(required => {
    const indexes = inventory[required.collection] || [];
    const equivalent = indexes.find(index => matchesHrIndex(required, index));
    const conflict = indexes.some(index => index.name === required.name && !matchesHrIndex(required, index));
    return { ...required, action: equivalent ? "present" : conflict ? "review_conflict" : "create_after_review" };
  });
}

// Scope this review to the actual HR collections only. Unknown unique indexes
// can still reject shared writes even after replacement indexes are installed.
// Nothing here authorizes removing a constraint or altering stored records.
export function reviewHrIndexes(inventory = {}) {
  const review = [];
  for (const collection of new Set(HR_ALL_INDEXES.map(index => index.collection))) {
    const required = HR_ALL_INDEXES.filter(index => index.collection === collection);
    for (const installed of inventory[collection] || []) {
      if (installed.name === "_id_" && JSON.stringify(installed.key) === '{"_id":1}') continue;
      if (required.some(index => matchesHrIndex(index, installed))) continue;
      const companyDependency = hrIndexHasCompanyDependency(installed);
      if (!companyDependency && !installed.unique && !installed.prepareUnique) continue;
      review.push({ collection, name: installed.name, key: installed.key, unique: Boolean(installed.unique),
        reason: companyDependency ? "legacy_company_index" : collection === "employees" && Object.hasOwn(installed.key || {}, "userId") ? "optional_user_uniqueness_requires_review" : "unrecognized_unique_constraint",
        blocksWrites: Boolean(installed.unique || installed.prepareUnique), action: "preserve_pending_separate_review" });
    }
  }
  return review;
}
