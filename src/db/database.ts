import Dexie, { type EntityTable } from 'dexie';
import { computeGitBlobSha } from '../core/gitBlobSha';
import {
  exportWorkspaceSnapshot,
  mergeImportIdempotent,
  parseWorkspaceImport,
  type WorkspaceData
} from '../core/portability';
import {
  CURRENT_SCHEMA_VERSION,
  createSingleTextBody,
  type Draft,
  DraftSchema,
  getPrimaryText,
  type Project,
  ProjectSchema,
  type Prompt,
  PromptSchema,
  type PromptVersion,
  PromptVersionSchema,
  type Snippet,
  SnippetSchema,
  updatePrimaryText,
  type VariableMeta
} from '../core/schema';
import {
  buildSnippetLock,
  detectSnippetSaveErrors,
  replaceSnippetTag,
  validateSnippetKey
} from '../core/snippetEngine';
import { buildSnippetMap, expandTemplate, extractVariablesFromTemplate } from '../core/tokens';
import { generateUuidV7 } from '../core/uuidv7';

export const SYSTEM_INBOX_ID = '00000000-0000-7000-8000-000000000001';

export interface LocalBackupRecord {
  id: string;
  entityKind: 'draft' | 'snippet';
  entityId: string;
  entityName: string;
  content: string;
  reason: 'rollback-backup' | 'sync-conflict-backup';
  createdAt: string;
}

export interface SyncMetaRecord {
  key: string;
  value: unknown;
  updatedAt: string;
}

export class PromptLoomDB extends Dexie {
  projects!: EntityTable<Project, 'id'>;
  prompts!: EntityTable<Prompt, 'id'>;
  drafts!: EntityTable<Draft, 'promptId'>;
  snippets!: EntityTable<Snippet, 'id'>;
  versions!: EntityTable<PromptVersion, 'id'>;
  backups!: EntityTable<LocalBackupRecord, 'id'>;
  syncMeta!: EntityTable<SyncMetaRecord, 'key'>;

  constructor(dbName = 'PromptLoomDB') {
    super(dbName);
    this.version(1).stores({
      projects: 'id, isInbox, deletedAt, updatedAt',
      prompts: 'id, projectId, liveVersionId, deletedAt, updatedAt',
      drafts: 'promptId, updatedAt',
      snippets: 'id, projectId, key, deletedAt, updatedAt',
      versions: 'id, promptId, versionNo, createdAt'
    });
    this.version(2).stores({
      projects: 'id, isInbox, deletedAt, updatedAt',
      prompts: 'id, projectId, liveVersionId, deletedAt, updatedAt',
      drafts: 'promptId, updatedAt',
      snippets: 'id, projectId, key, deletedAt, updatedAt',
      versions: 'id, promptId, versionNo, createdAt',
      backups: 'id, entityKind, entityId, createdAt',
      syncMeta: 'key, updatedAt'
    });
    this.on('versionchange', () => {
      this.close();
    });
  }
}

export const db = new PromptLoomDB();

function nowIso(): string {
  return new Date().toISOString();
}

/**
 * Ensures the built-in Inbox exists and seeds realistic starter data on first launch.
 */
export async function ensureWorkspaceInitialized(database: PromptLoomDB = db): Promise<void> {
  const existingProjects = await database.projects.count();
  if (existingProjects > 0) {
    const inbox = await database.projects.get(SYSTEM_INBOX_ID);
    if (!inbox) {
      const now = nowIso();
      await database.projects.put(
        ProjectSchema.parse({
          id: SYSTEM_INBOX_ID,
          name: '未归类 / 草稿箱',
          description: '系统内置草稿区，不可删除',
          isInbox: true,
          schemaVersion: CURRENT_SCHEMA_VERSION,
          createdAt: now,
          updatedAt: now,
          rev: 1,
          deletedAt: null
        })
      );
    }
    return;
  }

  const now = nowIso();
  const earlier = new Date(Date.now() - 86_400_000).toISOString();
  const csProjId = generateUuidV7();
  const mpProjId = generateUuidV7();

  const pRouterId = generateUuidV7();
  const pClassifierId = generateUuidV7();
  const pOutlineId = generateUuidV7();
  const pMeetingId = generateUuidV7();

  const sBrandId = generateUuidV7();
  const sComplianceId = generateUuidV7();
  const sEscalationId = generateUuidV7();
  const sWritingId = generateUuidV7();

  const brandToneContent =
    '## 回复风格与规范\n- 保持专业、克制、解决导向的 B 端顾问口吻，避免过度热情或机械套话。\n- 结论先行，分点给出可执行步骤，单次回复控制在 300 字以内。\n- 严禁编造未上线功能、价格折扣或 SLA 承诺。\n\n{{@compliance_footer}}';
  const oldBrandToneContent =
    '## 回复风格与规范\n- 保持专业、克制的 B 端顾问口吻，结论先行。\n- 单次回复控制在 350 字以内，严禁编造价格折扣。\n\n{{@compliance_footer}}';
  const complianceContent =
    '## 合规底线\n- 如客户消息包含手机号、API Key 或身份证号，回复中不得原样复述，需提示其已脱敏处理。\n- 涉及合同条款争议时，统一引导对接专属客户成功经理。';
  const escalationContent =
    '## 转人工触发条件\n当满足以下任一条件时，停止自动解答，在回复末尾附带 `[HANDOFF:PRIORITY]` 标记：\n1. 客户等级为 `enterprise` 且反馈生产环境故障；\n2. 同一问题连续追问 2 轮仍未解决；\n3. 客户明确表达投诉、退款或要求人工介入。';

  const routerV1Text = `你是星云 SaaS 的资深售前顾问，专注于 {{product_line}} 产品线。
当前客户等级：{{user_tier}} | 所在行业：{{industry}}

{{@brand_tone}}

{{@escalation_rule}}

## 知识库检索结果（由 Dify 注入）
{{#context#}}

## 当前用户提问
{{#sys.query#}}`;

  const routerDraftText = `你是星云 SaaS 的资深售前解决方案顾问，专注于 {{product_line}} 产品线。
当前客户画像：等级={{user_tier}} | 行业={{industry}} | 渠道={{entry_channel}}

{{@brand_tone}}

{{@escalation_rule}}

## 知识库检索结果（由 Dify 注入）
{{#context#}}

## 当前用户提问
{{#sys.query#}}

## 回答步骤
1. 先判断是否命中转人工条件；若命中，按规范输出安抚话术并附带标记。
2. 严格基于知识库事实作答，优先结合 {{industry}} 场景举例说明。
3. 若知识库未覆盖，坦诚说明并引导预约 15 分钟产品演示。`;

  const oldBrandHash = await computeGitBlobSha(oldBrandToneContent);
  const complianceHash = await computeGitBlobSha(complianceContent);
  const escalationHash = await computeGitBlobSha(escalationContent);

  const v1SnipMap = buildSnippetMap([
    SnippetSchema.parse({
      id: sBrandId,
      projectId: csProjId,
      key: 'brand_tone',
      content: oldBrandToneContent,
      createdAt: earlier,
      updatedAt: earlier
    }),
    SnippetSchema.parse({
      id: sComplianceId,
      projectId: csProjId,
      key: 'compliance_footer',
      content: complianceContent,
      createdAt: earlier,
      updatedAt: earlier
    }),
    SnippetSchema.parse({
      id: sEscalationId,
      projectId: csProjId,
      key: 'escalation_rule',
      content: escalationContent,
      createdAt: earlier,
      updatedAt: earlier
    })
  ]);
  const v1Expanded = expandTemplate(routerV1Text, v1SnipMap, 5);
  const v1Hash = await computeGitBlobSha(v1Expanded.flattened);
  const v1Id = generateUuidV7();

  await database.transaction(
    'rw',
    [database.projects, database.prompts, database.drafts, database.snippets, database.versions],
    async () => {
      await database.projects.bulkAdd([
        ProjectSchema.parse({
          id: SYSTEM_INBOX_ID,
          name: '未归类 / 草稿箱',
          description: '系统内置临时草稿区，不可删除',
          isInbox: true,
          createdAt: now,
          updatedAt: now
        }),
        ProjectSchema.parse({
          id: csProjId,
          name: 'B端智能客服 Agent',
          description: 'Dify 生产客服工作流提示词与公共规范',
          isInbox: false,
          createdAt: now,
          updatedAt: now
        }),
        ProjectSchema.parse({
          id: mpProjId,
          name: '公众号内容助手',
          description: '选题拆解、标题改写与行文风格模板',
          isInbox: false,
          createdAt: now,
          updatedAt: now
        })
      ]);

      await database.snippets.bulkAdd([
        SnippetSchema.parse({
          id: sBrandId,
          projectId: csProjId,
          key: 'brand_tone',
          description: 'B端企业客服语气规范、回复结构与安全底线',
          content: brandToneContent,
          variables: [],
          createdAt: earlier,
          updatedAt: now
        }),
        SnippetSchema.parse({
          id: sComplianceId,
          projectId: csProjId,
          key: 'compliance_footer',
          description: '二级嵌套片段：隐私脱敏与合规兜底声明',
          content: complianceContent,
          variables: [],
          createdAt: earlier,
          updatedAt: earlier
        }),
        SnippetSchema.parse({
          id: sEscalationId,
          projectId: csProjId,
          key: 'escalation_rule',
          description: '触发转接人工客服的 3 类高优条件',
          content: escalationContent,
          variables: [],
          createdAt: earlier,
          updatedAt: earlier
        }),
        SnippetSchema.parse({
          id: sWritingId,
          projectId: mpProjId,
          key: 'writing_style',
          description: '公众号通俗写作风格：少术语、多案例、短段落',
          content:
            '## 表达要求\n- 面向普通读者写作，不堆砌行业黑话；出现专业概念必须用日常类比解释。\n- 每段不超过 3 行，适配手机端阅读节奏。\n- 所有数据与案例必须标注明确出处或注明「待核实」。',
          variables: [],
          createdAt: earlier,
          updatedAt: earlier
        })
      ]);

      const classifierText = `你是工单路由分类器，请根据客户原话判断一级意图与紧急度。

历史对话轮次：{{#sys.dialogue_count#}}
待分类文本：{{ticket_text}}

仅输出合法 JSON 对象：{"intent": "bug|billing|feature|consult", "urgency": "P0|P1|P2", "summary": "20字内摘要"}`;

      const outlineText = `请围绕选题「{{topic}}」为「{{target_audience}}」拆解一篇 2500 字公众号深度文章大纲。

{{@writing_style}}

## 输出结构
1. 3 个反常识切入点（供选）
2. 四段式正文提纲（痛点场景 → 底层拆解 → 实操方法 → 行动建议）
3. 需补充查证的 2 项事实数据清单`;

      const meetingText = `请将以下原始会议记录整理为结构化纪要：
- 会议结论（最多 5 条）
- 待办事项（负责人 + 截止时间）
- 待拍板分歧点

会议主题：{{meeting_topic}}
原始记录：
{{raw_notes}}`;

      const routerVars = {
        product_line: { label: '产品线名称', source: 'Dify 会话变量 / CRM', example: '星云 BI 分析版', updatedAt: now },
        user_tier: { label: '客户等级', source: '鉴权接口透传', example: 'enterprise', updatedAt: now },
        industry: { label: '客户所属行业', source: '表单采集字段', example: '跨境电商', updatedAt: now },
        entry_channel: { label: '咨询来源渠道', source: '企微 / 官网气泡', example: '官网悬浮窗', updatedAt: now },
        legacy_region: { label: '历史大区编码', source: '旧版接口（已下线）', example: 'CN-EAST', updatedAt: now }
      };

      await database.prompts.bulkAdd([
        PromptSchema.parse({
          id: pRouterId,
          projectId: csProjId,
          name: '售前咨询主路由',
          description: 'Dify 主客服对话节点 System Prompt',
          variables: routerVars,
          liveVersionId: v1Id,
          liveMarkedAt: earlier,
          nextVersionNo: 2,
          createdAt: earlier,
          updatedAt: now
        }),
        PromptSchema.parse({
          id: pClassifierId,
          projectId: csProjId,
          name: '工单意图分类器',
          description: '前置轻量分类节点，输出结构化 JSON',
          variables: {
            ticket_text: { label: '用户原始工单内容', source: '用户输入节点', example: '财务导出报表报错 502，急着结账', updatedAt: now }
          },
          createdAt: now,
          updatedAt: now
        }),
        PromptSchema.parse({
          id: pOutlineId,
          projectId: mpProjId,
          name: '深度选题大纲拆解',
          description: '公众号长文结构生成',
          variables: {
            topic: { label: '文章核心选题', source: '手动输入', example: '为什么大多数 AI 客服上线一个月就被关掉', updatedAt: now },
            target_audience: { label: '目标读者画像', source: '手动输入', example: '一线业务主管与 B 端产品经理', updatedAt: now }
          },
          createdAt: now,
          updatedAt: now
        }),
        PromptSchema.parse({
          id: pMeetingId,
          projectId: SYSTEM_INBOX_ID,
          name: '临时会议纪要提炼',
          description: '日常随手整理会议文本',
          variables: {
            meeting_topic: { label: '会议主题', source: '手动输入', example: 'Q4 客服工作流灰度评审', updatedAt: now },
            raw_notes: { label: '原始记录文本', source: '粘贴', example: '1. 下周三灰度 20% 流量...', updatedAt: now }
          },
          createdAt: now,
          updatedAt: now
        })
      ]);

      await database.drafts.bulkAdd([
        DraftSchema.parse({ promptId: pRouterId, body: createSingleTextBody(routerDraftText), baseVersionId: v1Id, createdAt: earlier, updatedAt: now }),
        DraftSchema.parse({ promptId: pClassifierId, body: createSingleTextBody(classifierText), createdAt: now, updatedAt: now }),
        DraftSchema.parse({ promptId: pOutlineId, body: createSingleTextBody(outlineText), createdAt: now, updatedAt: now }),
        DraftSchema.parse({ promptId: pMeetingId, body: createSingleTextBody(meetingText), createdAt: now, updatedAt: now })
      ]);

      await database.versions.add(
        PromptVersionSchema.parse({
          id: v1Id,
          promptId: pRouterId,
          versionNo: 1,
          note: '首版上线：接入 brand_tone 与转人工触发条件',
          body: createSingleTextBody(routerV1Text),
          variables: {
            product_line: routerVars.product_line,
            user_tier: routerVars.user_tier,
            industry: routerVars.industry
          },
          snippetLock: {
            brand_tone: { id: sBrandId, key: 'brand_tone', content: oldBrandToneContent, hash: oldBrandHash },
            compliance_footer: { id: sComplianceId, key: 'compliance_footer', content: complianceContent, hash: complianceHash },
            escalation_rule: { id: sEscalationId, key: 'escalation_rule', content: escalationContent, hash: escalationHash }
          },
          flattened: v1Expanded.flattened,
          contentHash: v1Hash,
          rolledBackFrom: null,
          createdAt: earlier
        })
      );
    }
  );
}

/* ---------------- Project & Prompt Operations ---------------- */

export async function createProject(name: string, description = '', database: PromptLoomDB = db): Promise<Project> {
  const now = nowIso();
  const project = ProjectSchema.parse({
    id: generateUuidV7(),
    name: name.trim().slice(0, 80),
    description: description.trim(),
    isInbox: false,
    createdAt: now,
    updatedAt: now,
    rev: 1,
    deletedAt: null
  });
  await database.projects.add(project);
  return project;
}

export async function renameProject(projectId: string, name: string, database: PromptLoomDB = db): Promise<void> {
  const trimmed = name.trim().slice(0, 80);
  if (!trimmed) return;
  await database.transaction('rw', [database.projects], async () => {
    const existing = await database.projects.get(projectId);
    if (!existing || existing.isInbox) return;
    await database.projects.update(projectId, {
      name: trimmed,
      updatedAt: nowIso(),
      rev: existing.rev + 1
    });
  });
}

export async function softDeleteProject(projectId: string, database: PromptLoomDB = db): Promise<void> {
  const existing = await database.projects.get(projectId);
  if (!existing || existing.isInbox) {
    throw new Error('系统内置草稿箱不可删除');
  }
  const now = nowIso();
  await database.transaction('rw', [database.projects, database.prompts], async () => {
    const prompts = await database.prompts.where('projectId').equals(projectId).toArray();
    for (const p of prompts) {
      if (!p.deletedAt) {
        await database.prompts.update(p.id, {
          projectId: SYSTEM_INBOX_ID,
          updatedAt: now,
          rev: p.rev + 1
        });
      }
    }
    await database.projects.update(projectId, {
      deletedAt: now,
      updatedAt: now,
      rev: existing.rev + 1
    });
  });
}

export async function createPrompt(
  projectId: string,
  name = '未命名提示词',
  initialContent = '你是专业的 AI 助手，请根据 {{user_input}} 输出清晰结论。\n\n{{#sys.query#}}',
  database: PromptLoomDB = db
): Promise<Prompt> {
  const now = nowIso();
  const id = generateUuidV7();
  const prompt = PromptSchema.parse({
    id,
    projectId,
    name: name.trim() || '未命名提示词',
    description: '',
    variables: {},
    liveVersionId: null,
    liveMarkedAt: null,
    nextVersionNo: 1,
    createdAt: now,
    updatedAt: now,
    rev: 1,
    deletedAt: null
  });
  const draft = DraftSchema.parse({
    promptId: id,
    body: createSingleTextBody(initialContent),
    baseVersionId: null,
    createdAt: now,
    updatedAt: now,
    rev: 1
  });
  await database.transaction('rw', [database.prompts, database.drafts], async () => {
    await database.prompts.add(prompt);
    await database.drafts.add(draft);
  });
  return prompt;
}

export async function updatePromptName(promptId: string, name: string, database: PromptLoomDB = db): Promise<void> {
  const safeName = (name.trim() || '未命名提示词').slice(0, 120);
  await database.transaction('rw', [database.prompts], async () => {
    const existing = await database.prompts.get(promptId);
    if (!existing) return;
    await database.prompts.update(promptId, {
      name: safeName,
      updatedAt: nowIso(),
      rev: existing.rev + 1
    });
  });
}

export async function movePromptToProject(
  promptId: string,
  targetProjectId: string,
  copySnippets: Snippet[] = [],
  database: PromptLoomDB = db
): Promise<void> {
  const existing = await database.prompts.get(promptId);
  if (!existing || existing.projectId === targetProjectId) return;
  const now = nowIso();
  await database.transaction('rw', [database.prompts, database.snippets], async () => {
    for (const src of copySnippets) {
      const cloned = SnippetSchema.parse({
        ...src,
        id: generateUuidV7(),
        projectId: targetProjectId,
        createdAt: now,
        updatedAt: now,
        rev: 1,
        deletedAt: null
      });
      await database.snippets.add(cloned);
    }
    await database.prompts.update(promptId, {
      projectId: targetProjectId,
      updatedAt: now,
      rev: existing.rev + 1
    });
  });
}

export async function saveDraftContent(promptId: string, content: string, database: PromptLoomDB = db): Promise<void> {
  const now = nowIso();
  await database.transaction('rw', [database.drafts, database.prompts], async () => {
    const existing = await database.drafts.get(promptId);
    if (existing) {
      await database.drafts.update(promptId, {
        body: updatePrimaryText(existing.body, content),
        updatedAt: now,
        rev: existing.rev + 1
      });
    } else {
      await database.drafts.add(
        DraftSchema.parse({
          promptId,
          body: createSingleTextBody(content),
          createdAt: now,
          updatedAt: now,
          rev: 1
        })
      );
    }
    const prompt = await database.prompts.get(promptId);
    if (prompt) {
      await database.prompts.update(promptId, { updatedAt: now });
    }
  });
}

export async function updatePromptVariableMeta(
  promptId: string,
  varName: string,
  patch: Partial<Pick<VariableMeta, 'label' | 'source' | 'example'>>,
  database: PromptLoomDB = db
): Promise<void> {
  await database.transaction('rw', [database.prompts], async () => {
    const existing = await database.prompts.get(promptId);
    if (!existing) return;
    const now = nowIso();
    const prev = existing.variables[varName] ?? { label: '', source: '', example: '', updatedAt: now };
    await database.prompts.update(promptId, {
      variables: {
        ...existing.variables,
        [varName]: { ...prev, ...patch, updatedAt: now }
      },
      updatedAt: now,
      rev: existing.rev + 1
    });
  });
}

export async function removePromptVariableMeta(
  promptId: string,
  varName: string,
  database: PromptLoomDB = db
): Promise<void> {
  const existing = await database.prompts.get(promptId);
  if (!existing || !(varName in existing.variables)) return;
  const nextVars = { ...existing.variables };
  delete nextVars[varName];
  await database.prompts.update(promptId, {
    variables: nextVars,
    updatedAt: nowIso(),
    rev: existing.rev + 1
  });
}

export async function softDeletePrompt(promptId: string, database: PromptLoomDB = db): Promise<void> {
  const existing = await database.prompts.get(promptId);
  if (!existing) return;
  const now = nowIso();
  await database.prompts.update(promptId, {
    deletedAt: now,
    updatedAt: now,
    rev: existing.rev + 1
  });
}

export async function restorePrompt(promptId: string, database: PromptLoomDB = db): Promise<void> {
  const existing = await database.prompts.get(promptId);
  if (!existing) return;
  const project = await database.projects.get(existing.projectId);
  const safeProjectId = project && !project.deletedAt ? existing.projectId : SYSTEM_INBOX_ID;
  await database.prompts.update(promptId, {
    projectId: safeProjectId,
    deletedAt: null,
    updatedAt: nowIso(),
    rev: existing.rev + 1
  });
}

export async function purgePromptPermanently(promptId: string, database: PromptLoomDB = db): Promise<void> {
  await database.transaction('rw', [database.prompts, database.drafts, database.versions], async () => {
    await database.prompts.delete(promptId);
    await database.drafts.delete(promptId);
    await database.versions.where('promptId').equals(promptId).delete();
  });
}

/* ---------------- M2: Snippet CRUD, Cycle Guard & Rename Sync ---------------- */

export async function createSnippet(
  projectId: string,
  key: string,
  description = '新公共片段',
  content = '## 片段规范\n- 请在此编写可复用段落。',
  database: PromptLoomDB = db
): Promise<Snippet> {
  const check = validateSnippetKey(key.trim());
  if (!check.valid) throw new Error(check.error);

  const existing = await database.snippets
    .where('projectId')
    .equals(projectId)
    .filter((s) => !s.deletedAt && s.key === key.trim())
    .first();
  if (existing) throw new Error(`本项目已存在同名片段 {{@${key.trim()}}}`);

  const now = nowIso();
  const snippet = SnippetSchema.parse({
    id: generateUuidV7(),
    projectId,
    key: key.trim(),
    description: description.trim(),
    content,
    variables: extractVariablesFromTemplate(content, {}).activeVars.map((v) => v.name),
    createdAt: now,
    updatedAt: now,
    rev: 1,
    deletedAt: null
  });
  await database.snippets.add(snippet);
  return snippet;
}

export async function saveSnippetContent(
  snippetId: string,
  patch: { description?: string; content: string },
  database: PromptLoomDB = db
): Promise<void> {
  const existing = await database.snippets.get(snippetId);
  if (!existing || existing.deletedAt) throw new Error('片段不存在或已删除');

  const projectSnippets = await database.snippets
    .where('projectId')
    .equals(existing.projectId)
    .filter((s) => !s.deletedAt)
    .toArray();

  const errors = detectSnippetSaveErrors(existing.key, patch.content, projectSnippets, 5);
  if (errors.length > 0) {
    throw new Error(errors[0]!.message);
  }

  const snippetMap = buildSnippetMap(projectSnippets);
  const vars = extractVariablesFromTemplate(patch.content, snippetMap).activeVars.map((v) => v.name);

  await database.snippets.update(snippetId, {
    description: patch.description !== undefined ? patch.description : existing.description,
    content: patch.content,
    variables: vars,
    updatedAt: nowIso(),
    rev: existing.rev + 1
  });
}

export async function renameSnippetAndSyncProject(
  snippetId: string,
  newKeyRaw: string,
  database: PromptLoomDB = db
): Promise<{ updatedDrafts: number; updatedSnippets: number }> {
  const newKey = newKeyRaw.trim();
  const check = validateSnippetKey(newKey);
  if (!check.valid) throw new Error(check.error);

  const existing = await database.snippets.get(snippetId);
  if (!existing || existing.deletedAt) throw new Error('片段不存在');
  if (existing.key === newKey) return { updatedDrafts: 0, updatedSnippets: 0 };

  const collision = await database.snippets
    .where('projectId')
    .equals(existing.projectId)
    .filter((s) => !s.deletedAt && s.key === newKey && s.id !== snippetId)
    .first();
  if (collision) throw new Error(`本项目已存在同名片段 {{@${newKey}}}`);

  const oldKey = existing.key;
  const now = nowIso();
  let updatedDrafts = 0;
  let updatedSnippets = 0;

  await database.transaction('rw', [database.snippets, database.prompts, database.drafts], async () => {
    await database.snippets.update(snippetId, {
      key: newKey,
      updatedAt: now,
      rev: existing.rev + 1
    });

    const projectPrompts = await database.prompts
      .where('projectId')
      .equals(existing.projectId)
      .filter((p) => !p.deletedAt)
      .toArray();

    for (const p of projectPrompts) {
      const draft = await database.drafts.get(p.id);
      if (!draft) continue;
      const oldText = getPrimaryText(draft.body);
      const nextText = replaceSnippetTag(oldText, oldKey, newKey);
      if (nextText !== oldText) {
        await database.drafts.update(p.id, {
          body: updatePrimaryText(draft.body, nextText),
          updatedAt: now,
          rev: draft.rev + 1
        });
        updatedDrafts++;
      }
    }

    const otherSnippets = await database.snippets
      .where('projectId')
      .equals(existing.projectId)
      .filter((s) => !s.deletedAt && s.id !== snippetId)
      .toArray();

    for (const s of otherSnippets) {
      const nextText = replaceSnippetTag(s.content, oldKey, newKey);
      if (nextText !== s.content) {
        await database.snippets.update(s.id, {
          content: nextText,
          updatedAt: now,
          rev: s.rev + 1
        });
        updatedSnippets++;
      }
    }
  });

  return { updatedDrafts, updatedSnippets };
}

export async function softDeleteSnippet(snippetId: string, database: PromptLoomDB = db): Promise<void> {
  const existing = await database.snippets.get(snippetId);
  if (!existing) return;
  const now = nowIso();
  await database.snippets.update(snippetId, {
    deletedAt: now,
    updatedAt: now,
    rev: existing.rev + 1
  });
}

export async function restoreSnippet(snippetId: string, database: PromptLoomDB = db): Promise<void> {
  await database.transaction('rw', [database.snippets, database.projects], async () => {
    const existing = await database.snippets.get(snippetId);
    if (!existing) return;
    const parentProj = await database.projects.get(existing.projectId);
    const safeProjectId = parentProj && !parentProj.deletedAt ? existing.projectId : SYSTEM_INBOX_ID;
    let restoredKey = existing.key;
    const activeSameKey = await database.snippets
      .where('projectId')
      .equals(safeProjectId)
      .filter((s) => !s.deletedAt && s.id !== snippetId && s.key === restoredKey)
      .first();
    if (activeSameKey) {
      restoredKey = `${existing.key}_restored_${Date.now().toString(36).slice(-4)}`.slice(0, 60);
    }
    await database.snippets.update(snippetId, {
      projectId: safeProjectId,
      key: restoredKey,
      deletedAt: null,
      updatedAt: nowIso(),
      rev: existing.rev + 1
    });
  });
}

/* ---------------- M3: Immutable Version Publishing, Live Pointer & Rollback ---------------- */
/* NOTE: By architectural contract, PromptVersion rows are strictly append-only (no update/delete API). */

export async function publishPromptVersion(
  promptId: string,
  note: string,
  setAsLive: boolean,
  database: PromptLoomDB = db
): Promise<PromptVersion> {
  const prompt = await database.prompts.get(promptId);
  const draft = await database.drafts.get(promptId);
  if (!prompt || !draft) throw new Error('提示词或草稿不存在');

  const projectSnippets = await database.snippets
    .where('projectId')
    .equals(prompt.projectId)
    .filter((s) => !s.deletedAt)
    .toArray();

  const text = getPrimaryText(draft.body);
  const snippetMap = buildSnippetMap(projectSnippets);
  const expanded = expandTemplate(text, snippetMap, 5);
  if (expanded.errors.length > 0) {
    throw new Error(`发布已阻断：${expanded.errors[0]!.message}`);
  }

  const snippetLock = await buildSnippetLock(text, projectSnippets);
  const contentHash = await computeGitBlobSha(expanded.flattened);
  const now = nowIso();
  const versionId = generateUuidV7();
  const versionNo = prompt.nextVersionNo;

  const activeVarNames = new Set(
    extractVariablesFromTemplate(text, snippetMap).activeVars.map((v) => v.name)
  );
  const frozenVars: Record<string, VariableMeta> = {};
  for (const name of activeVarNames) {
    const meta = prompt.variables[name];
    if (meta) frozenVars[name] = { ...meta };
  }

  const version = PromptVersionSchema.parse({
    id: versionId,
    promptId,
    versionNo,
    note: note.trim() || `发布 v${versionNo}`,
    body: draft.body,
    variables: frozenVars,
    snippetLock,
    flattened: expanded.flattened,
    contentHash,
    rolledBackFrom: null,
    createdAt: now
  });

  await database.transaction('rw', [database.versions, database.prompts, database.drafts], async () => {
    await database.versions.add(version);
    await database.prompts.update(promptId, {
      nextVersionNo: versionNo + 1,
      liveVersionId: setAsLive ? versionId : prompt.liveVersionId,
      liveMarkedAt: setAsLive ? now : prompt.liveMarkedAt,
      updatedAt: now,
      rev: prompt.rev + 1
    });
    await database.drafts.update(promptId, {
      baseVersionId: versionId,
      updatedAt: now,
      rev: draft.rev + 1
    });
  });

  return version;
}

export async function setLivePromptVersion(
  promptId: string,
  versionId: string,
  database: PromptLoomDB = db
): Promise<void> {
  const prompt = await database.prompts.get(promptId);
  if (!prompt) return;
  const now = nowIso();
  await database.prompts.update(promptId, {
    liveVersionId: versionId,
    liveMarkedAt: now,
    updatedAt: now,
    rev: prompt.rev + 1
  });
}

export async function rollbackVersionToDraft(
  promptId: string,
  versionId: string,
  database: PromptLoomDB = db
): Promise<LocalBackupRecord> {
  const prompt = await database.prompts.get(promptId);
  const draft = await database.drafts.get(promptId);
  const version = await database.versions.get(versionId);
  if (!prompt || !draft || !version) throw new Error('无法找到目标版本或草稿');

  const now = nowIso();
  const backup: LocalBackupRecord = {
    id: generateUuidV7(),
    entityKind: 'draft',
    entityId: promptId,
    entityName: `${prompt.name}（回滚 v${version.versionNo} 前备份）`,
    content: getPrimaryText(draft.body),
    reason: 'rollback-backup',
    createdAt: now
  };

  await database.transaction('rw', [database.backups, database.drafts, database.prompts], async () => {
    await database.backups.add(backup);
    await database.drafts.update(promptId, {
      body: version.body,
      baseVersionId: version.id,
      updatedAt: now,
      rev: draft.rev + 1
    });
    await database.prompts.update(promptId, {
      updatedAt: now,
      rev: prompt.rev + 1
    });
  });

  return backup;
}

export async function addLocalBackup(
  record: Omit<LocalBackupRecord, 'id' | 'createdAt'>,
  database: PromptLoomDB = db
): Promise<LocalBackupRecord> {
  const full: LocalBackupRecord = {
    ...record,
    id: generateUuidV7(),
    createdAt: nowIso()
  };
  await database.backups.add(full);
  return full;
}

/* ---------------- M5: Full Workspace Export / Idempotent Import & Sync Persistence ---------------- */

export async function readFullWorkspace(database: PromptLoomDB = db): Promise<WorkspaceData> {
  const [projects, prompts, drafts, snippets, versions] = await Promise.all([
    database.projects.toArray(),
    database.prompts.toArray(),
    database.drafts.toArray(),
    database.snippets.toArray(),
    database.versions.toArray()
  ]);
  return { projects, prompts, drafts, snippets, versions };
}

export async function applyWorkspaceSnapshotToDb(
  merged: WorkspaceData,
  database: PromptLoomDB = db
): Promise<void> {
  await database.transaction(
    'rw',
    [database.projects, database.prompts, database.drafts, database.snippets, database.versions],
    async () => {
      if (merged.projects.length > 0) await database.projects.bulkPut(merged.projects);
      if (merged.prompts.length > 0) await database.prompts.bulkPut(merged.prompts);
      if (merged.drafts.length > 0) await database.drafts.bulkPut(merged.drafts);
      if (merged.snippets.length > 0) await database.snippets.bulkPut(merged.snippets);
      // Immutable versions: only insert missing IDs, never overwrite existing
      for (const v of merged.versions) {
        const exists = await database.versions.get(v.id);
        if (!exists) await database.versions.add(v);
      }
    }
  );
}

/**
 * Authoritative reconciliation writer used exclusively by SyncEngine:
 * - Deletes local rows removed remotely or pruned after 30-day retention (preventing resurrection).
 * - Upserts mutable entities.
 * - Inserts missing versions AND applies SyncEngine offline `versionNo` collision bumps (keeping content/hash/lock immutable).
 */
export async function reconcileSyncedWorkspaceToDb(
  synced: WorkspaceData,
  database: PromptLoomDB = db
): Promise<void> {
  await database.transaction(
    'rw',
    [database.projects, database.prompts, database.drafts, database.snippets, database.versions],
    async () => {
      const keepProjects = new Set(synced.projects.map((p) => p.id));
      const keepPrompts = new Set(synced.prompts.map((p) => p.id));
      const keepDrafts = new Set(synced.drafts.map((d) => d.promptId));
      const keepSnippets = new Set(synced.snippets.map((s) => s.id));
      const keepVersions = new Set(synced.versions.map((v) => v.id));

      const [curProj, curPrm, curDrf, curSnp, curVer] = await Promise.all([
        database.projects.toArray(),
        database.prompts.toArray(),
        database.drafts.toArray(),
        database.snippets.toArray(),
        database.versions.toArray()
      ]);

      const delProj = curProj.filter((x) => !keepProjects.has(x.id)).map((x) => x.id);
      const delPrm = curPrm.filter((x) => !keepPrompts.has(x.id)).map((x) => x.id);
      const delDrf = curDrf.filter((x) => !keepDrafts.has(x.promptId)).map((x) => x.promptId);
      const delSnp = curSnp.filter((x) => !keepSnippets.has(x.id)).map((x) => x.id);
      const delVer = curVer.filter((x) => !keepVersions.has(x.id)).map((x) => x.id);

      if (delProj.length) await database.projects.bulkDelete(delProj);
      if (delPrm.length) await database.prompts.bulkDelete(delPrm);
      if (delDrf.length) await database.drafts.bulkDelete(delDrf);
      if (delSnp.length) await database.snippets.bulkDelete(delSnp);
      if (delVer.length) await database.versions.bulkDelete(delVer);

      if (synced.projects.length > 0) await database.projects.bulkPut(synced.projects);
      if (synced.prompts.length > 0) await database.prompts.bulkPut(synced.prompts);
      if (synced.drafts.length > 0) await database.drafts.bulkPut(synced.drafts);
      if (synced.snippets.length > 0) await database.snippets.bulkPut(synced.snippets);

      for (const v of synced.versions) {
        const exists = await database.versions.get(v.id);
        if (!exists) {
          await database.versions.add(v);
        } else if (exists.versionNo !== v.versionNo) {
          // Only permit SyncEngine's offline collision versionNo re-sequencing
          await database.versions.update(v.id, { versionNo: v.versionNo });
        }
      }
    }
  );
}

export async function exportWorkspaceJsonFromDb(database: PromptLoomDB = db): Promise<string> {
  const data = await readFullWorkspace(database);
  return exportWorkspaceSnapshot(data);
}

export async function importWorkspaceJsonToDb(
  jsonText: string,
  database: PromptLoomDB = db
): Promise<{ projects: number; prompts: number; snippets: number; versions: number }> {
  const incoming = parseWorkspaceImport(jsonText);
  const existing = await readFullWorkspace(database);
  const merged = mergeImportIdempotent(existing, incoming);
  await applyWorkspaceSnapshotToDb(merged, database);
  return {
    projects: incoming.projects.length,
    prompts: incoming.prompts.length,
    snippets: incoming.snippets.length,
    versions: incoming.versions.length
  };
}

export async function loadSyncMeta<T>(key: string, database: PromptLoomDB = db): Promise<T | null> {
  const row = await database.syncMeta.get(key);
  return row ? (row.value as T) : null;
}

export async function saveSyncMeta(key: string, value: unknown, database: PromptLoomDB = db): Promise<void> {
  await database.syncMeta.put({ key, value, updatedAt: nowIso() });
}
