/**
 * Dify Prompt & Workflow Variable Rules (Verified in M0 against langgenius/dify).
 *
 * 1. Standard custom prompt variable: {{var_name}}
 *    - Allowed chars in Dify: letters, digits, underscore; cannot start with digit in strict mode.
 *    - Max length in Dify UI/workflow fields: 30 chars (nested selector) / 48 chars (input variable).
 * 2. Workflow / Chatflow system & node reference: {{#selector#}}
 *    - Official Dify VARIABLE_PATTERN: \{\{#([a-zA-Z0-9_]{1,50}(?:\.[a-zA-Z_][a-zA-Z0-9_]{0,29}){1,10})#\}\}
 *    - Plus Dify special single-segment refs: {{#context#}}, {{#query#}}, {{#histories#}}
 * 3. PromptLoom project-local snippet reference: {{@snippet_key}}
 */

export const DIFY_CUSTOM_VAR_REGEX = /^[a-zA-Z_][a-zA-Z0-9_]{0,47}$/;
export const DIFY_WORKFLOW_SELECTOR_REGEX = /^[a-zA-Z0-9_]{1,50}(?:\.[a-zA-Z_][a-zA-Z0-9_]{0,29}){1,10}$/;
export const DIFY_SPECIAL_SINGLETONS = new Set(['context', 'query', 'histories']);

export const TEMPLATE_TOKEN_REGEX = /(\{\{#[^#{}]+#\}\}|\{\{@[^@{}]+\}\}|\{\{[^{}]+\}\})/g;

export type TemplateToken =
  | { type: 'text'; raw: string; from: number; to: number }
  | { type: 'var'; raw: string; name: string; validDify: boolean; warning?: string; from: number; to: number }
  | { type: 'snippet'; raw: string; key: string; from: number; to: number }
  | { type: 'dify'; raw: string; selector: string; validWorkflowRef: boolean; from: number; to: number };

export function validateDifyVarName(name: string): { valid: boolean; warning?: string } {
  if (!name) return { valid: false, warning: '变量名不能为空' };
  if (name.length > 48) return { valid: false, warning: 'Dify 变量名长度建议不超过 48 个字符' };
  if (/^\d/.test(name)) return { valid: false, warning: 'Dify 变量名不建议以数字开头' };
  if (!DIFY_CUSTOM_VAR_REGEX.test(name)) {
    return { valid: false, warning: 'Dify 仅支持英文字母、数字和下划线（不能含空格、连字符或中文）' };
  }
  return { valid: true };
}

export function isValidDifyWorkflowSelector(selector: string): boolean {
  return DIFY_SPECIAL_SINGLETONS.has(selector) || DIFY_WORKFLOW_SELECTOR_REGEX.test(selector);
}

export function tokenizePromptTemplate(text: string): TemplateToken[] {
  const tokens: TemplateToken[] = [];
  if (!text) return tokens;

  TEMPLATE_TOKEN_REGEX.lastIndex = 0;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = TEMPLATE_TOKEN_REGEX.exec(text)) !== null) {
    if (match.index > lastIndex) {
      tokens.push({
        type: 'text',
        raw: text.slice(lastIndex, match.index),
        from: lastIndex,
        to: match.index
      });
    }

    const raw = match[0];
    const from = match.index;
    const to = from + raw.length;

    if (raw.startsWith('{{#') && raw.endsWith('#}}')) {
      const selector = raw.slice(3, -3).trim();
      tokens.push({
        type: 'dify',
        raw,
        selector,
        validWorkflowRef: isValidDifyWorkflowSelector(selector),
        from,
        to
      });
    } else if (raw.startsWith('{{@') && raw.endsWith('}}')) {
      tokens.push({
        type: 'snippet',
        raw,
        key: raw.slice(3, -2).trim(),
        from,
        to
      });
    } else {
      const name = raw.slice(2, -2).trim();
      const check = validateDifyVarName(name);
      tokens.push({
        type: 'var',
        raw,
        name,
        validDify: check.valid,
        warning: check.warning,
        from,
        to
      });
    }

    lastIndex = to;
  }

  if (lastIndex < text.length) {
    tokens.push({
      type: 'text',
      raw: text.slice(lastIndex),
      from: lastIndex,
      to: text.length
    });
  }

  return tokens;
}
