/**
 * A small JSON Schema subset validator for tool arguments (guard layer, Section 4). The same
 * schemas are sent to the model with `strict: true`, but the guard never trusts that: every
 * argument object is checked here before any route is called.
 */
export interface Schema {
  type: "object" | "string" | "integer" | "number" | "boolean" | "array";
  description?: string;
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: false;
  enum?: readonly (string | number)[];
  pattern?: string;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  items?: Schema;
  minItems?: number;
  maxItems?: number;
}

export type Check = { ok: true } | { ok: false; error: string };

export function validate(schema: Schema, v: unknown, path = "input"): Check {
  const fail = (m: string): Check => ({ ok: false, error: `${path} ${m}` });
  switch (schema.type) {
    case "object": {
      if (!v || typeof v !== "object" || Array.isArray(v)) return fail("must be an object");
      const o = v as Record<string, unknown>;
      for (const r of schema.required ?? []) if (o[r] === undefined) return fail(`is missing ${r}`);
      for (const [k, val] of Object.entries(o)) {
        const p = schema.properties?.[k];
        if (!p) {
          if (schema.additionalProperties === false) return fail(`has unknown field ${k}`);
          continue;
        }
        if (val === undefined) continue;
        const c = validate(p, val, `${path}.${k}`);
        if (!c.ok) return c;
      }
      return { ok: true };
    }
    case "string": {
      if (typeof v !== "string") return fail("must be a string");
      if (schema.minLength !== undefined && v.length < schema.minLength) return fail(`must be at least ${schema.minLength} characters`);
      if (schema.maxLength !== undefined && v.length > schema.maxLength) return fail(`must be at most ${schema.maxLength} characters`);
      if (schema.pattern && !new RegExp(schema.pattern).test(v)) return fail("has the wrong format");
      if (schema.enum && !schema.enum.includes(v)) return fail(`must be one of ${schema.enum.join(", ")}`);
      return { ok: true };
    }
    case "integer":
    case "number": {
      if (typeof v !== "number" || !Number.isFinite(v)) return fail("must be a number");
      if (schema.type === "integer" && !Number.isInteger(v)) return fail("must be an integer");
      if (schema.minimum !== undefined && v < schema.minimum) return fail(`must be at least ${schema.minimum}`);
      if (schema.maximum !== undefined && v > schema.maximum) return fail(`must be at most ${schema.maximum}`);
      if (schema.enum && !schema.enum.includes(v)) return fail(`must be one of ${schema.enum.join(", ")}`);
      return { ok: true };
    }
    case "boolean":
      return typeof v === "boolean" ? { ok: true } : fail("must be true or false");
    case "array": {
      if (!Array.isArray(v)) return fail("must be an array");
      if (schema.minItems !== undefined && v.length < schema.minItems) return fail(`must have at least ${schema.minItems} items`);
      if (schema.maxItems !== undefined && v.length > schema.maxItems) return fail(`must have at most ${schema.maxItems} items`);
      for (const [i, x] of v.entries()) {
        const c = validate(schema.items!, x, `${path}[${i}]`);
        if (!c.ok) return c;
      }
      return { ok: true };
    }
  }
}
