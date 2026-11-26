import Dexie, { type EntityTable } from 'dexie';
import {
  CURRENT_SCHEMA_VERSION,
  createSingleTextBody,
  type Draft,
  DraftSchema,
  type Project,
  ProjectSchema,
  type Prompt,
  PromptSchema,
  type PromptVersion,
  type Snippet,
  SnippetSchema,
  updatePrimaryText,
  type VariableMeta
} from '../core/schema';
import { generateUuidV7 } from '../core/uuidv7';

export const SYSTEM_INBOX_ID = '00000000-0000-7000-8000-000000000001';

export class PromptLoomDB extends Dexie {
  projects!: EntityTable<Project, 'id'>;
  prompts!: EntityTable<Prompt, 'id'>;
  drafts!: EntityTable<Draft, 'promptId'>;
  snippets!: EntityTable<Snippet, 'id'>;
  versions!: EntityTable<PromptVersion, 'id'>;

  constructor(dbName = 'PromptLoomDB') {
    super(dbName);
    this.version(1).stores({
      projects: 'id, isInbox, deletedAt, updatedAt',
      prompts: 'id, projectId, liveVersionId, deletedAt, updatedAt',
      drafts: 'promptId, updatedAt',
      snippets: 'id, projectId, key, deletedAt, updatedAt',
      versions: 'id, promptId, versionNo, createdAt'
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
  const csProjId = generateUuidV7();
  const mpProjId = generateUuidV7();

  const pRouterId = generateUuidV7();
  const pClassifierId = generateUuidV7();
  const pOutlineId = generateUuidV7();
  const pMeetingId = generateUuidV7();

  const sBrandId = generateUuidV7();
  const sComplianceId = generateUuidV7();
  const sEscalationId = generateUuidV7();

  await database.transaction(
    'rw',
    [database.projects, database.prompts, database.drafts, database.snippets],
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
          content:
            '## 回复风格与规范\n- 保持专业、克制、解决导向的 B 端顾问口吻，避免过度热情或机械套话。\n- 结论先行，分点给出可执行步骤，单次回复控制在 300 字以内。\n- 严禁编造未上线功能、价格折扣或 SLA 承诺。\n\n{{@compliance_footer}}',
          variables: [],
          createdAt: now,
          updatedAt: now
        }),
        SnippetSchema.parse({
          id: sComplianceId,
          projectId: csProjId,
          key: 'compliance_footer',
          description: '二级嵌套片段：隐私脱敏与合规兜底声明',
          content:
            '## 合规底线\n- 如客户消息包含手机号、API Key 或身份证号，回复中不得原样复述，需提示其已脱敏处理。\n- 涉及合同条款争议时，统一引导对接专属客户成功经理。',
          variables: [],
          createdAt: now,
          updatedAt: now
        }),
        SnippetSchema.parse({
          id: sEscalationId,
          projectId: csProjId,
          key: 'escalation_rule',
          description: '触发转接人工客服的 3 类高优条件',
          content:
            '## 转人工触发条件\n当满足以下任一条件时，停止自动解答，在回复末尾附带 `[HANDOFF:PRIORITY]` 标记：\n1. 客户等级为 `enterprise` 且反馈生产环境故障；\n2. 同一问题连续追问 2 轮仍未解决；\n3. 客户明确表达投诉、退款或要求人工介入。',
          variables: [],
          createdAt: now,
          updatedAt: now
        })
      ]);

      const routerText = `你是星云 SaaS 的资深售前解决方案顾问，专注于 {{product_line}} 产品线。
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

      const classifierText = `你是工单路由分类器，请根据客户原话判断一级意图与紧急度。

历史对话轮次：{{#sys.dialogue_count#}}
待分类文本：{{ticket_text}}

仅输出合法 JSON 对象：{"intent": "bug|billing|feature|consult", "urgency": "P0|P1|P2", "summary": "20字内摘要"}`;

      const outlineText = `请围绕选题「{{topic}}」为「{{target_audience}}」拆解一篇 2500 字公众号深度文章大纲。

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

      await database.prompts.bulkAdd([
        PromptSchema.parse({
          id: pRouterId,
          projectId: csProjId,
          name: '售前咨询主路由',
          description: 'Dify 主客服对话节点 System Prompt',
          variables: {
            product_line: { label: '产品线名称', source: 'Dify 会话变量 / CRM', example: '星云 BI 分析版', updatedAt: now },
            user_tier: { label: '客户等级', source: '鉴权接口透传', example: 'enterprise', updatedAt: now },
            industry: { label: '客户所属行业', source: '表单采集字段', example: '跨境电商', updatedAt: now },
            entry_channel: { label: '咨询来源渠道', source: '企微 / 官网气泡', example: '官网悬浮窗', updatedAt: now },
            legacy_region: { label: '历史大区编码', source: '旧版接口（已下线）', example: 'CN-EAST', updatedAt: now }
          },
          createdAt: now,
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
        DraftSchema.parse({ promptId: pRouterId, body: createSingleTextBody(routerText), createdAt: now, updatedAt: now }),
        DraftSchema.parse({ promptId: pClassifierId, body: createSingleTextBody(classifierText), createdAt: now, updatedAt: now }),
        DraftSchema.parse({ promptId: pOutlineId, body: createSingleTextBody(outlineText), createdAt: now, updatedAt: now }),
        DraftSchema.parse({ promptId: pMeetingId, body: createSingleTextBody(meetingText), createdAt: now, updatedAt: now })
      ]);
    }
  );
}

/* ---------------- Repository Operations ---------------- */

export async function createProject(name: string, description = '', database: PromptLoomDB = db): Promise<Project> {
  const now = nowIso();
  const project = ProjectSchema.parse({
    id: generateUuidV7(),
    name: name.trim(),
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
  const existing = await database.projects.get(projectId);
  if (!existing || existing.isInbox) return;
  const trimmed = name.trim();
  if (!trimmed) return;
  await database.projects.update(projectId, {
    name: trimmed,
    updatedAt: nowIso(),
    rev: existing.rev + 1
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
  const existing = await database.prompts.get(promptId);
  if (!existing) return;
  await database.prompts.update(promptId, {
    name: name.trim() || '未命名提示词',
    updatedAt: nowIso(),
    rev: existing.rev + 1
  });
}

export async function movePromptToProject(
  promptId: string,
  targetProjectId: string,
  database: PromptLoomDB = db
): Promise<void> {
  const existing = await database.prompts.get(promptId);
  if (!existing || existing.projectId === targetProjectId) return;
  await database.prompts.update(promptId, {
    projectId: targetProjectId,
    updatedAt: nowIso(),
    rev: existing.rev + 1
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
  const existing = await database.prompts.get(promptId);
  if (!existing) return;
  const now = nowIso();
  const prev = existing.variables[varName] ?? { label: '', source: '', example: '', updatedAt: now };
  const nextVars = {
    ...existing.variables,
    [varName]: {
      ...prev,
      ...patch,
      updatedAt: now
    }
  };
  await database.prompts.update(promptId, {
    variables: nextVars,
    updatedAt: now,
    rev: existing.rev + 1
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
  await database.transaction('rw', [database.prompts, database.drafts], async () => {
    await database.prompts.delete(promptId);
    await database.drafts.delete(promptId);
  });
}
