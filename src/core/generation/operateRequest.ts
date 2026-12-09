// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

const MAX_OPERATE_ROWS = 100;
const MAX_OPERATE_ID_LENGTH = 256;
const MAX_OPERATE_BODY_BYTES = 1_048_576;
const SAFE_ROW_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const RESERVED_FILE_NAMES = new Set(['request', 'response']);

export interface OperateOperation {
  readonly name: string;
  readonly takesValue: boolean;
}

export interface OperateFormatSpec {
  readonly extension: 'xml' | 'json';
  readonly pathKind: 'XPath' | 'JSONPath';
  readonly operations: readonly OperateOperation[];
}

export const OPERATE_FORMATS: Readonly<Record<'xml' | 'json', OperateFormatSpec>> = {
  xml: {
    extension: 'xml',
    pathKind: 'XPath',
    operations: [
      { name: 'appendChild', takesValue: true },
      { name: 'clearAttributes', takesValue: false },
      { name: 'clearChildren', takesValue: false },
      { name: 'delete', takesValue: false },
      { name: 'mergeAttributes', takesValue: true },
      { name: 'removeAttributes', takesValue: true },
      { name: 'removeChild', takesValue: true },
      { name: 'replaceAttribute', takesValue: true },
      { name: 'replaceChildren', takesValue: true },
      { name: 'replaceNode', takesValue: true },
      { name: 'set', takesValue: true },
      { name: 'upsertAttribute', takesValue: true },
      { name: 'upsertNode', takesValue: true },
    ],
  },
  json: {
    extension: 'json',
    pathKind: 'JSONPath',
    operations: [
      { name: 'appendItem', takesValue: true },
      { name: 'clearArray', takesValue: false },
      { name: 'clearObject', takesValue: false },
      { name: 'delete', takesValue: false },
      { name: 'mergeObject', takesValue: true },
      { name: 'removeItem', takesValue: true },
      { name: 'removeProperties', takesValue: true },
      { name: 'replaceArray', takesValue: true },
      { name: 'set', takesValue: true },
      { name: 'upsertProperty', takesValue: true },
    ],
  },
};

/** Returns the Operate format specification for [artifactPath], or null if not XML or JSON. */
export function operateFormatOf(artifactPath: string): OperateFormatSpec | null {
  const fileName = artifactPath.slice(artifactPath.lastIndexOf('/') + 1);
  const dot = fileName.lastIndexOf('.');
  if (dot < 0) {
    return null;
  }
  const ext = fileName.slice(dot + 1).toLowerCase();
  if (ext === 'xml' || ext === 'json') {
    return OPERATE_FORMATS[ext];
  }
  return null;
}

export type NotMatchedAction = 'warn' | 'error';

export interface OperateRow {
  readonly id: string;
  readonly operations: readonly string[];
}

/** Builds `<operation>(<path>, <value>)` or `<operation>(<path>)`. */
export function operateCommand(operation: OperateOperation, targetPath: string, value: string): string {
  const target = targetPath.trim();
  if (!target) {
    throw new Error('Enter a path.');
  }
  if (target.includes(',')) {
    throw new Error('A path cannot contain a comma, because the command splits at the first comma.');
  }
  if (target.includes('\n') || target.includes('\r')) {
    throw new Error('A path must stay on one line.');
  }
  if (!operation.takesValue) {
    return `${operation.name}(${target})`;
  }
  const text = value.trim();
  if (!text) {
    throw new Error("Enter a value. Quote a string, for example 'text'.");
  }
  if (text.includes('\n') || text.includes('\r')) {
    throw new Error('A value must stay on one line.');
  }
  return `${operation.name}(${target}, ${text})`;
}

const CURL_CALL = [
  'curl --fail-with-body --silent --request POST \\',
  '  "$DATAMIMIC_URL/api/v2/projects/$PROJECT_ID/tasks/$TASK_ID/artifacts/operate" \\',
  '  -H "Authorization: Bearer $PROJECT_TOKEN" \\',
  "  -H 'Content-Type: application/json' \\",
  '  --data @request.json',
];

const WRITE_EACH_ARTIFACT = [
  'jq --raw-output \'.artifacts | to_entries[] | "\\(.key)\\t\\(.value.id).\\({"application/xml": "xml", "application/json": "json"}[.value.media_type])"\' response.json |',
  "  while IFS=$'\\t' read -r index file; do",
  '    jq --join-output --argjson index "$index" \'.artifacts[$index].content\' response.json > "$file"',
  '  done &&',
  'jq --raw-output \'.artifacts[] | select(any(.outcomes[]; .status != "applied")) | "\\(.id): \\([.outcomes[] | select(.status != "applied") | "\\(.operation_index) \\(.status) \\(.path)"] | join(", "))"\' response.json',
];

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export class OperateRequest {
  private cachedBody: string | null = null;

  constructor(
    public readonly artifact: string,
    public readonly action: NotMatchedAction,
    public readonly rows: readonly OperateRow[],
  ) {}

  /** Validation problems that the platform rejects. */
  problems(): string[] {
    const issues: string[] = [];
    if (this.rows.length === 0) {
      issues.push('Add at least one row.');
    }
    if (this.rows.length > MAX_OPERATE_ROWS) {
      issues.push(`A call has at most ${MAX_OPERATE_ROWS} rows.`);
    }
    for (const row of this.rows) {
      if (row.id.length > MAX_OPERATE_ID_LENGTH) {
        issues.push(`The row ID "${row.id.slice(0, 20)}…" has more than ${MAX_OPERATE_ID_LENGTH} characters.`);
      }
    }
    if (Buffer.byteLength(this.body(), 'utf8') > MAX_OPERATE_BODY_BYTES) {
      issues.push('The request is larger than 1 MiB.');
    }
    return issues;
  }

  /** Validation problems specific to shell output filenames generated by the curl script. */
  scriptProblems(): string[] {
    const issues: string[] = [];
    for (const row of this.rows) {
      if (!SAFE_ROW_ID.test(row.id)) {
        issues.push(
          `The row ID "${row.id}" must start with a letter or digit and use only letters, digits, dot, underscore and hyphen.`,
        );
      }
      if (RESERVED_FILE_NAMES.has(row.id.toLowerCase())) {
        issues.push(`The row ID "${row.id}" is the name of a file that the command uses. Choose another ID.`);
      }
    }
    const lowerIds = new Set(this.rows.map((r) => r.id.toLowerCase()));
    if (lowerIds.size !== this.rows.length) {
      issues.push('Each row ID must be unique, and a different case does not count.');
    }
    return issues;
  }

  body(): string {
    if (this.cachedBody === null) {
      this.cachedBody = `${JSON.stringify(
        {
          operation_not_matched_action: this.action,
          rows: this.rows.map((row) => ({
            id: row.id,
            artifact: this.artifact,
            operations: [...row.operations],
          })),
        },
        null,
        2,
      )}\n`;
    }
    return this.cachedBody;
  }

  /** Builds a shell script that reads `$PROJECT_TOKEN` from the user's shell and never embeds a secret. */
  script(url: string, projectId: string, task: string): string {
    const allProblems = [...this.problems(), ...this.scriptProblems()];
    if (allProblems.length > 0) {
      throw new Error(allProblems[0]);
    }
    const format = operateFormatOf(this.artifact);
    if (!format) {
      throw new Error('The Operate API works on XML or JSON artifacts only.');
    }
    const header = [
      `export DATAMIMIC_URL=${shellQuote(url)}`,
      `export PROJECT_ID=${shellQuote(projectId)}`,
      `export TASK_ID=${shellQuote(task)}`,
      '# Set PROJECT_TOKEN in your shell before you run the command. The extension never writes the token.',
      '',
    ];
    const call = [...CURL_CALL.slice(0, -1), `${CURL_CALL[CURL_CALL.length - 1]} \\`];
    const read =
      this.rows.length === 1
        ? [`  | jq --raw-output '.artifacts[0].content' > ${this.rows[0].id}.${format.extension}`]
        : ['  --show-error --output response.json &&', ...WRITE_EACH_ARTIFACT];
    return [...header, ...call, ...read].join('\n');
  }
}

export interface OperateOutcome {
  readonly operation_index: number;
  readonly command: string;
  readonly status: string;
  readonly path?: string | null;
}

export interface OperatedArtifact {
  readonly id: string;
  readonly content: string;
  readonly media_type: string;
  readonly outcomes?: readonly OperateOutcome[];
}

export interface OperateResponse {
  readonly task_id: string;
  readonly operate_id: string;
  readonly artifacts: readonly OperatedArtifact[];
}

export function renderOperateResponse(response: OperateResponse): string {
  const lines: string[] = [`Task: ${response.task_id}`, `Operate ID: ${response.operate_id}`];
  for (const artifact of response.artifacts) {
    lines.push('');
    lines.push(`${artifact.id} (${artifact.media_type})`);
    const without = (artifact.outcomes ?? []).filter((o) => o.status !== 'applied');
    if (without.length === 0) {
      lines.push('All operations applied.');
    } else {
      for (const item of without) {
        const suffix = item.path ? ` (path ${item.path})` : '';
        lines.push(`${item.operation_index} ${item.status}: ${item.command}${suffix}`);
      }
    }
    lines.push(artifact.content);
  }
  return lines.join('\n');
}
