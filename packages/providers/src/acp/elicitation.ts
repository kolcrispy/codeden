import {
  type AnswerFormat,
  answerFormatName,
  parseNumberAnswer,
  parseYesNo,
  type UserQuestion,
} from "@codeden/contracts";
import { shorten } from "../util/text";
import type {
  AcpElicitationProperty,
  AcpElicitationRequest,
  AcpElicitationSchema,
  AcpElicitationValue,
} from "./protocol";

/**
 * An ACP form (`elicitation/create` with `mode: "form"`) as CodeDen questions and the answers
 * back as its content. The schema is a flat object of primitive fields, the same shape MCP
 * elicitation uses: choices become options, a lone checkbox becomes Yes/No, numbers carry their
 * format. ACP's "Other" convention (`<field>__other`) becomes free text on the choice it belongs
 * to, so the agent receives the free text in the property it expects.
 */

/** The option that leaves an optional field empty. */
export const LEAVE_EMPTY = "Leave empty";
const YES = "Yes";
const NO = "No";

/** One property of a form, after checking what it is. */
export interface ElicitationField {
  /** The property name: the key of its value in the content. */
  name: string;
  /** The question id (the name, unless it can't be one). */
  id: string;
  label: string;
  description?: string;
  required: boolean;
  type: "text" | "number" | "boolean" | "choice" | "choices";
  /** Values and their labels, for `choice` and `choices`. */
  choices: { value: string; label: string; description?: string }[];
  /** The property a choice field's free-text "Other" answer goes to. */
  other?: string;
  /** The property's default, as question answers (option labels for choices). */
  default?: string[];
  /** A number field's format. */
  format?: AnswerFormat;
}

export interface ElicitationForm {
  message: string;
  fields: ElicitationField[];
  questions: UserQuestion[];
}

/** The form as fields and questions, or why its schema can't be shown safely. */
export function elicitationForm(
  req: AcpElicitationRequest,
): { form: ElicitationForm } | { unsupported: string } {
  if (req.mode !== undefined && req.mode !== "form") {
    return { unsupported: `elicitation mode ${req.mode} is not a form` };
  }
  const schema = req.requestedSchema;
  if (!isObject(schema) || !isObject(schema.properties)) {
    return { unsupported: "the form has no fields" };
  }
  const fields: ElicitationField[] = [];
  const names = Object.keys(schema.properties);
  const taken = new Set(names);
  for (const [index, name] of names.entries()) {
    if (!name || name.length > 200) {
      return { unsupported: `field ${index + 1} has no usable name` };
    }
    const property = schema.properties[name];
    if (!isObject(property)) return { unsupported: `field ${name} is not a schema` };
    const base = name.replace(/__other$/, "");
    if (base !== name && taken.has(base) && isChoice(schema.properties[base])) continue;
    const field = fieldOf(name, index, property, requiredOf(schema, name));
    if (typeof field === "string") return { unsupported: field };
    if (
      (field.type === "choice" || field.type === "choices") &&
      taken.has(`${name}__other`) &&
      isObject(schema.properties[`${name}__other`])
    ) {
      field.other = `${name}__other`;
    }
    fields.push(field);
  }
  if (fields.length === 0) return { unsupported: "the form has no fields" };
  const message = req.message?.trim() ?? "";
  return {
    form: {
      message,
      fields,
      questions: fields.map((field, index) => questionOf(message, field, index, fields.length)),
    },
  };
}

/**
 * The form's content from the answers (keyed by question id), or what doesn't fit: a required
 * field without an answer, a number the user typed as words, a choice that isn't offered.
 */
export function elicitationContent(
  form: ElicitationForm,
  answers: Record<string, string[]>,
): { content: Record<string, AcpElicitationValue> } | { problems: string[] } {
  const content: Record<string, AcpElicitationValue> = {};
  const problems: string[] = [];
  for (const field of form.fields) {
    const given = (answers[field.id] ?? []).map((a) => a.trim()).filter(Boolean);
    const values = given.filter((a) => a !== LEAVE_EMPTY);
    const fallback = field.default?.map((a) => a.trim()).filter(Boolean) ?? [];
    const settled = values.length > 0 ? values : fallback;
    if (settled.length === 0) {
      if (field.required) problems.push(`${field.label}: needs an answer.`);
      continue;
    }
    const value = read(field, settled);
    if ("problem" in value) problems.push(`${field.label}: ${value.problem}`);
    else Object.assign(content, value.content);
  }
  return problems.length > 0 ? { problems } : { content };
}

function fieldOf(
  name: string,
  index: number,
  s: AcpElicitationProperty,
  required: boolean,
): ElicitationField | string {
  const label = s.title?.trim() || name;
  const base = {
    name,
    id: name.length > 0 && name.length <= 200 ? name : `field-${index}`,
    label,
    ...(s.description?.trim() ? { description: s.description.trim() } : {}),
    required,
    choices: [] as ElicitationField["choices"],
  };
  if (s.type === "boolean") {
    return { ...base, type: "boolean", ...defaultOf(s.default) };
  }
  if (s.type === "number" || s.type === "integer") {
    return {
      ...base,
      type: "number",
      format: s.type === "integer" ? "integer" : "number",
      ...defaultOf(s.default),
    };
  }
  if (s.type === "array") {
    const choices = arrayChoices(s.items);
    if (!choices || choices.length === 0) return `${label}: its list has no choices`;
    return {
      ...base,
      type: "choices",
      choices,
      ...defaultOf(s.default, choices),
    };
  }
  const choices = stringChoices(s);
  if (choices) {
    if (choices.length === 0) return `${label}: its choices aren't strings`;
    return {
      ...base,
      type: "choice",
      choices,
      ...defaultOf(s.default, choices),
    };
  }
  if (s.type === undefined || s.type === "string") {
    return { ...base, type: "text", ...defaultOf(s.default) };
  }
  return `${label}: ${s.type} fields are not supported`;
}

function isChoice(property: unknown): boolean {
  if (!isObject(property)) return false;
  if (property.type === "array") {
    return (arrayChoices(property.items as AcpElicitationProperty["items"])?.length ?? 0) > 0;
  }
  return (stringChoices(property as AcpElicitationProperty)?.length ?? 0) > 0;
}

function stringChoices(s: AcpElicitationProperty): ElicitationField["choices"] | undefined {
  if (Array.isArray(s.oneOf)) {
    return unique(
      s.oneOf
        .filter((o) => isObject(o) && typeof o.const === "string")
        .map((o) => ({
          value: o.const,
          label: o.title?.trim() || o.const,
          ...(o.description?.trim() ? { description: o.description.trim() } : {}),
        })),
    );
  }
  if (Array.isArray(s.enum)) {
    return unique(
      s.enum.map((value, i) => ({
        value,
        label: s.enumNames?.[i]?.trim() || value,
      })),
    );
  }
  return undefined;
}

function arrayChoices(
  items: AcpElicitationProperty["items"],
): ElicitationField["choices"] | undefined {
  if (!isObject(items)) return undefined;
  if (Array.isArray(items.anyOf)) {
    return unique(
      items.anyOf
        .filter((o) => isObject(o) && typeof o.const === "string")
        .map((o) => ({
          value: o.const,
          label: o.title?.trim() || o.const,
          ...(o.description?.trim() ? { description: o.description.trim() } : {}),
        })),
    );
  }
  if (Array.isArray(items.enum))
    return unique(items.enum.map((value) => ({ value, label: value })));
  return undefined;
}

function unique(choices: ElicitationField["choices"]): ElicitationField["choices"] {
  const seen = new Set<string>([LEAVE_EMPTY]);
  return choices.map((c) => {
    const label = c.label.trim() || c.value;
    let free = seen.has(label) ? `${label} (${c.value})` : label;
    for (let n = 2; seen.has(free); n++) free = `${label} (${c.value}) ${n}`;
    seen.add(free);
    return { ...c, label: free };
  });
}

/** The property's default as answers: booleans as Yes/No, values as their option labels. */
function defaultOf(value: unknown, choices?: ElicitationField["choices"]): { default?: string[] } {
  if (value === undefined || value === null) return {};
  const list = Array.isArray(value) ? value : [value];
  const answers = list.flatMap((entry) => {
    if (typeof entry === "boolean") return [entry ? YES : NO];
    if (typeof entry === "string") return [choices?.find((c) => c.value === entry)?.label ?? entry];
    if (typeof entry === "number") return [String(entry)];
    return [];
  });
  return answers.length > 0 ? { default: [...new Set(answers)] } : {};
}

function requiredOf(schema: AcpElicitationSchema, name: string): boolean {
  return Array.isArray(schema.required) && schema.required.includes(name);
}

function questionOf(
  message: string,
  field: ElicitationField,
  index: number,
  count: number,
): UserQuestion {
  const options =
    field.type === "boolean"
      ? [{ label: YES }, { label: NO }]
      : field.choices.map((c) => ({
          label: c.label,
          ...(c.description ? { description: c.description } : {}),
        }));
  const ask = field.description || field.label;
  // OMP's ask form sends a generic "Answer N questions" message; its fields are the questions.
  const lead = /^Answer \d+ questions?$/i.test(message) ? "" : message;
  const question =
    index === 0 && lead && lead !== ask && lead !== field.label
      ? count === 1
        ? lead
        : `${lead}\n\n${ask}`
      : ask;
  return {
    id: field.id,
    header: shorten(field.label, 40),
    question,
    options: field.required ? options : [...options, { label: LEAVE_EMPTY }],
    multiSelect: field.type === "choices",
    allowFreeText: field.type === "text" || field.type === "number" || field.other !== undefined,
    ...(field.format ? { format: field.format } : {}),
    ...(field.default?.length ? { default: field.default } : {}),
  };
}

function read(
  field: ElicitationField,
  values: string[],
): { content: Record<string, AcpElicitationValue> } | { problem: string } {
  const [one] = values;
  switch (field.type) {
    case "text":
      return { content: { [field.name]: values.join("\n") } };
    case "number": {
      const value =
        values.length === 1 && one !== undefined
          ? parseNumberAnswer(one, field.format ?? "number")
          : undefined;
      return value === undefined
        ? { problem: expected(field, values) }
        : { content: { [field.name]: value } };
    }
    case "boolean": {
      const value = values.length === 1 && one !== undefined ? parseYesNo(one) : undefined;
      return value === undefined
        ? { problem: expected(field, values) }
        : { content: { [field.name]: value } };
    }
    case "choice": {
      const picked = values.flatMap((v) => choice(field, v) ?? []);
      const extra = values.filter((v) => choice(field, v) === undefined);
      if (picked.length > 1) return { problem: "pick one of the options." };
      if (extra.length > 0 && field.other === undefined) return { problem: expected(field, extra) };
      const content: Record<string, AcpElicitationValue> = {};
      if (picked[0]) content[field.name] = picked[0].value;
      if (extra.length > 0 && field.other) content[field.other] = extra.join("\n");
      return picked[0] || extra.length > 0 ? { content } : { problem: "pick one of the options." };
    }
    case "choices": {
      const picked = values.flatMap((v) => choice(field, v) ?? []);
      const extra = values.filter((v) => choice(field, v) === undefined);
      if (extra.length > 0 && field.other === undefined) return { problem: expected(field, extra) };
      const content: Record<string, AcpElicitationValue> = {};
      if (picked.length > 0) content[field.name] = picked.map((c) => c.value);
      if (extra.length > 0 && field.other) content[field.other] = extra.join("\n");
      return picked.length > 0 || extra.length > 0
        ? { content }
        : { problem: "pick at least one option." };
    }
  }
}

function choice(
  field: ElicitationField,
  answer: string,
): ElicitationField["choices"][number] | undefined {
  return (
    field.choices.find((c) => c.label === answer) ?? field.choices.find((c) => c.value === answer)
  );
}

/** Why `values` don't fit `field`, saying what it takes. */
function expected(field: ElicitationField, values: string[]): string {
  const given = values.map((v) => `"${v.length > 60 ? `${v.slice(0, 59)}…` : v}"`).join(", ");
  switch (field.type) {
    case "number":
      return `${given} isn't ${answerFormatName(field.format ?? "number")}.`;
    case "boolean":
      return `${given} isn't Yes or No.`;
    case "choice":
      return `${given} isn't one of the options. Pick one of: ${field.choices.map((c) => c.label).join(", ")}.`;
    case "choices":
      return `${given} aren't all options. Pick from: ${field.choices.map((c) => c.label).join(", ")}.`;
    case "text":
      return `${given} doesn't fit.`;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
