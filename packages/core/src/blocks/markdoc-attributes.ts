import type { ZodTypeAny } from 'zod'
import { isCollectionRef } from './collection-ref'

export interface MarkdocAttr {
  type: 'String' | 'Number' | 'Boolean' | 'Array'
  default?: unknown
  matches?: string[]
  /** Numeric bounds/step lifted from zod .min/.max/.multipleOf checks. Editor-facing
   *  (slider ranges via resolveControls); the Markdoc include generator ignores them. */
  min?: number
  max?: number
  step?: number
  /** True when the author MUST supply a value: the zod type is neither `.optional()` nor
   *  `.default(…)`. Editor-facing like the bounds above — #1125 serves it to the admin so a
   *  collection's entry form can mark required fields, rather than the editor discovering them
   *  from a 422 on save. The Markdoc include generator ignores it.
   *  Enforced by packages/core/test/blocks/resolve-controls-required.test.ts. */
  required: boolean
  /** Set when the value must name something resolved from config rather than a fixed set —
   *  today only `'collection'` (a `collectionRef()` prop, #1126). The Markdoc include
   *  generator resolves it to the declared collection names; resolveControls maps it to the
   *  collection picker. */
  ref?: 'collection'
}

/** zod 4 records a schema's kind as `_def.type` ('string', 'number', 'enum', …). Read
 *  structurally rather than with `instanceof` for the dual-instance reason `isZodObject`
 *  documents. */
interface ZodDefLike {
  type?: string
  innerType?: ZodTypeAny
  defaultValue?: unknown
  entries?: Record<string, string | number>
  shape?: Record<string, ZodTypeAny>
  checks?: Array<{ _zod?: { def?: { check?: string; value?: unknown } } }>
}

const defOf = (schema: unknown): ZodDefLike | undefined =>
  (schema as { _def?: ZodDefLike } | undefined)?._def

const BASE: Record<string, MarkdocAttr['type']> = {
  string: 'String',
  number: 'Number',
  boolean: 'Boolean',
  // Markdoc supports Array-typed tag attributes natively ({% tag items=[…] %});
  // element validation stays with the block's zod contract at the content boundary.
  array: 'Array'
}

/** Peel ZodOptional/ZodDefault, capturing a default value if one is present and whether
 *  anything was peeled at all — a bare type is required of the author, either wrapper means
 *  it is not (a `.default()` supplies the value; an `.optional()` permits its absence). */
function unwrap(schema: ZodTypeAny): {
  inner: ZodTypeAny
  default?: unknown
  required: boolean
} {
  let s: ZodTypeAny = schema
  let def: unknown
  let required = true
  for (
    let d = defOf(s);
    d?.type === 'optional' || d?.type === 'default';
    d = defOf(s)
  ) {
    // zod 4 stores the default as a value (a getter that returns a fresh copy), not a thunk.
    if (d.type === 'default') def = d.defaultValue
    required = false
    s = d.innerType as ZodTypeAny
  }
  return { inner: s, default: def, required }
}

/** Map a block's zod `props` object to Markdoc attribute descriptors — the same zod
 *  authored for validation, reused as the DRY single source. Throws on an unsupported
 *  type so a registration is never silently lossy. */
export function markdocAttributesFor(
  props: ZodTypeAny
): Record<string, MarkdocAttr> {
  const def = defOf(props)
  if (def?.type !== 'object' || !def.shape) {
    throw new Error('markdocAttributesFor: props must be a z.object schema')
  }
  const out: Record<string, MarkdocAttr> = {}
  for (const [name, field] of Object.entries(def.shape)) {
    const { inner, default: dflt, required } = unwrap(field)
    const innerDef = defOf(inner)
    const tn = innerDef?.type ?? ''
    let attr: MarkdocAttr
    if (tn === 'enum') {
      attr = {
        type: 'String',
        required,
        matches: Object.values(innerDef?.entries ?? {}).map(String)
      }
    } else if (tn === 'string' && isCollectionRef(inner)) {
      attr = { type: 'String', ref: 'collection', required }
    } else if (BASE[tn]) {
      attr = { type: BASE[tn], required }
      if (tn === 'number') {
        // .min/.positive → greater_than, .max/.negative → less_than, .multipleOf → multiple_of.
        // A later check of the same kind wins, as it did with zod 3's check list.
        for (const c of innerDef?.checks ?? []) {
          const cd = c._zod?.def
          if (typeof cd?.value !== 'number') continue
          if (cd.check === 'greater_than') attr.min = cd.value
          else if (cd.check === 'less_than') attr.max = cd.value
          else if (cd.check === 'multiple_of') attr.step = cd.value
        }
      }
    } else {
      throw new Error(
        `markdocAttributesFor: attr "${name}" has unsupported zod type "${tn}"`
      )
    }
    if (dflt !== undefined) attr.default = dflt
    out[name] = attr
  }
  return out
}
