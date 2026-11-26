/**
 * PromptLoom (词织) — Shared Prototype Domain Engine & Sample Data
 * Works over both file:// and http:// with zero build dependencies.
 */
(function (global) {
  'use strict';

  const TOKEN_REGEX = /(\{\{#[^#{}]+#\}\}|\{\{@[^@{}]+\}\}|\{\{[^{}]+\}\})/g;
  const DIFY_VAR_VALID = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function simpleHash(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16).padStart(8, '0');
  }

  function estimateTokens(text) {
    if (!text) return 0;
    let cjk = 0;
    let other = 0;
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code >= 0x4e00 && code <= 0x9fff) cjk++;
      else other++;
    }
    return Math.max(1, Math.round(cjk * 0.68 + other * 0.28));
  }

  function tokenize(text) {
    const tokens = [];
    if (!text) return tokens;
    let lastIndex = 0;
    TOKEN_REGEX.lastIndex = 0;
    let match;
    while ((match = TOKEN_REGEX.exec(text)) !== null) {
      if (match.index > lastIndex) {
        tokens.push({ type: 'text', raw: text.slice(lastIndex, match.index) });
      }
      const raw = match[0];
      if (raw.startsWith('{{#') && raw.endsWith('#}}')) {
        tokens.push({ type: 'dify', raw, name: raw.slice(3, -3).trim() });
      } else if (raw.startsWith('{{@') && raw.endsWith('}}')) {
        tokens.push({ type: 'snippet', raw, key: raw.slice(3, -2).trim() });
      } else {
        const name = raw.slice(2, -2).trim();
        tokens.push({ type: 'var', raw, name, validDify: DIFY_VAR_VALID.test(name) });
      }
      lastIndex = match.index + raw.length;
    }
    if (lastIndex < text.length) {
      tokens.push({ type: 'text', raw: text.slice(lastIndex) });
    }
    return tokens;
  }

  function getProjectSnippetsMap(snippets, projectId) {
    const map = {};
    for (const s of snippets) {
      if (s.projectId === projectId && !s.deletedAt) {
        map[s.key] = s;
      }
    }
    return map;
  }

  /**
   * Expand template recursively with DFS (maxDepth = 5), cycle detection, and attribution segments.
   */
  function expandTemplate(text, snippetsByKey, maxDepth = 5) {
    const errors = [];
    const usedSnippets = {};
    const segments = [];

    function walk(str, stack, rootSnippet) {
      const tokens = tokenize(str);
      for (const tk of tokens) {
        if (tk.type === 'snippet') {
          const key = tk.key;
          const snip = snippetsByKey[key];
          if (!snip) {
            errors.push({ type: 'missing', key, message: `缺少公共片段 {{@${key}}}` });
            segments.push({ text: tk.raw, source: rootSnippet, error: 'missing', missingKey: key });
            continue;
          }
          if (stack.includes(key)) {
            const path = [...stack, key].join(' → ');
            errors.push({ type: 'cycle', key, path, message: `检测到循环引用：${path}` });
            segments.push({ text: tk.raw, source: rootSnippet, error: 'cycle' });
            continue;
          }
          if (stack.length >= maxDepth) {
            errors.push({ type: 'depth', key, message: `片段嵌套超过最大 ${maxDepth} 层：{{@${key}}}` });
            segments.push({ text: tk.raw, source: rootSnippet, error: 'depth' });
            continue;
          }
          usedSnippets[key] = {
            id: snip.id,
            key: snip.key,
            description: snip.description,
            content: snip.content,
            hash: simpleHash(snip.content)
          };
          walk(snip.content, [...stack, key], key);
        } else {
          segments.push({ text: tk.raw, source: rootSnippet, tokenType: tk.type });
        }
      }
    }

    walk(text || '', [], null);
    const flattened = segments.map((s) => s.text).join('');
    return { flattened, segments, errors, usedSnippets };
  }

  /**
   * Extract variables from template + referenced snippets, ignoring Dify {{#...#}} refs.
   */
  function extractVariables(text, snippetsByKey) {
    const vars = new Map();
    const difyRefs = new Set();

    function scan(str, fromSnippet, stack) {
      const tokens = tokenize(str);
      for (const tk of tokens) {
        if (tk.type === 'var') {
          if (!vars.has(tk.name)) {
            vars.set(tk.name, {
              name: tk.name,
              validDify: tk.validDify,
              fromSnippets: new Set(),
              inMain: false
            });
          }
          const entry = vars.get(tk.name);
          if (fromSnippet) entry.fromSnippets.add(fromSnippet);
          else entry.inMain = true;
        } else if (tk.type === 'dify') {
          difyRefs.add(tk.name);
        } else if (tk.type === 'snippet') {
          const snip = snippetsByKey[tk.key];
          if (snip && !stack.includes(tk.key) && stack.length < 5) {
            scan(snip.content, tk.key, [...stack, tk.key]);
          }
        }
      }
    }

    scan(text || '', null, []);
    return {
      activeVars: Array.from(vars.values()).map((v) => ({
        ...v,
        fromSnippets: Array.from(v.fromSnippets)
      })),
      difyRefs: Array.from(difyRefs)
    };
  }

  /**
   * Detect if saving a snippet would create a cycle.
   */
  function detectSnippetCycle(snippetKey, newContent, snippetsByKey) {
    const tempMap = { ...snippetsByKey, [snippetKey]: { key: snippetKey, content: newContent } };
    const res = expandTemplate(`{{@${snippetKey}}}`, tempMap, 5);
    return res.errors.filter((e) => e.type === 'cycle' || e.type === 'depth');
  }

  /**
   * Render flattened text with example values substituted.
   */
  function renderWithExamples(flattenedText, varMetaMap) {
    const tokens = tokenize(flattenedText);
    return tokens.map((tk) => {
      if (tk.type === 'var') {
        const meta = varMetaMap && varMetaMap[tk.name];
        if (meta && meta.example) {
          return { text: meta.example, substituted: true, varName: tk.name };
        }
        return { text: tk.raw, substituted: false, missingExample: true, varName: tk.name };
      }
      if (tk.type === 'dify') {
        return { text: tk.raw, dify: true };
      }
      return { text: tk.raw };
    });
  }

  /**
   * Syntax-highlighted HTML for synchronized editor backdrop.
   */
  function renderHighlightedEditorHtml(text, snippetsByKey, highlightVarName) {
    if (!text) return '\n';
    const tokens = tokenize(text);
    const out = tokens.map((tk) => {
      const safe = escapeHtml(tk.raw);
      if (tk.type === 'var') {
        const active = highlightVarName && tk.name === highlightVarName ? ' tok-focus' : '';
        const invalid = !tk.validDify ? ' tok-warn' : '';
        return `<span class="tok-var${active}${invalid}">${safe}</span>`;
      }
      if (tk.type === 'snippet') {
        const exists = Boolean(snippetsByKey[tk.key]);
        if (!exists) {
          return `<span class="tok-err" title="未找到片段 ${escapeHtml(tk.key)}">${safe}</span>`;
        }
        return `<span class="tok-snip" data-snippet="${escapeHtml(tk.key)}">${safe}</span>`;
      }
      if (tk.type === 'dify') {
        return `<span class="tok-dify">${safe}</span>`;
      }
      return safe;
    }).join('');
    // Trailing newline ensures mirror height matches textarea when ending with newline
    return out + (text.endsWith('\n') ? ' ' : '');
  }

  /**
   * Reverse references for a snippet key within a project.
   */
  function findReverseReferences(snippetKey, projectId, state) {
    const results = [];
    const targetTag = `{{@${snippetKey}}}`;
    for (const p of state.prompts) {
      if (p.projectId === projectId && !p.deletedAt) {
        const draft = state.drafts[p.id];
        if (draft && draft.content.includes(targetTag)) {
          results.push({ kind: 'prompt', id: p.id, name: p.name, liveVersionId: p.liveVersionId });
        }
      }
    }
    for (const s of state.snippets) {
      if (s.projectId === projectId && !s.deletedAt && s.key !== snippetKey) {
        if (s.content.includes(targetTag)) {
          results.push({ kind: 'snippet', id: s.id, name: `{{@${s.key}}}`, key: s.key });
        }
      }
    }
    return results;
  }

  /**
   * Check if a frozen version's snippetLock has drifted from current snippets.
   */
  function detectVersionDrift(version, projectSnippetsMap) {
    if (!version || !version.snippetLock) return [];
    const drifted = [];
    for (const [key, locked] of Object.entries(version.snippetLock)) {
      const current = projectSnippetsMap[key];
      if (!current) {
        drifted.push({ key, reason: 'deleted' });
      } else if (simpleHash(current.content) !== locked.hash) {
        drifted.push({ key, reason: 'modified' });
      }
    }
    return drifted;
  }

  /**
   * Check missing snippets when moving a prompt from one project to another.
   */
  function findMissingSnippetsForMove(draftContent, fromProjectId, toProjectId, state) {
    const fromMap = getProjectSnippetsMap(state.snippets, fromProjectId);
    const toMap = getProjectSnippetsMap(state.snippets, toProjectId);
    const expanded = expandTemplate(draftContent, fromMap, 5);
    const missing = [];
    for (const key of Object.keys(expanded.usedSnippets)) {
      if (!toMap[key] && fromMap[key]) {
        missing.push(fromMap[key]);
      }
    }
    return missing;
  }

  /**
   * Line-based LCS Diff for side-by-side comparison.
   */
  function computeLineDiff(leftText, rightText) {
    const a = (leftText || '').split('\n');
    const b = (rightText || '').split('\n');
    const m = a.length;
    const n = b.length;
    const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        if (a[i] === b[j]) dp[i][j] = dp[i + 1][j + 1] + 1;
        else dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    const rows = [];
    let i = 0, j = 0, lnA = 1, lnB = 1;
    let added = 0, removed = 0;
    while (i < m || j < n) {
      if (i < m && j < n && a[i] === b[j]) {
        rows.push({ type: 'same', leftNo: lnA++, rightNo: lnB++, left: a[i], right: b[j] });
        i++; j++;
      } else if (j < n && (i === m || dp[i][j + 1] >= dp[i + 1][j])) {
        rows.push({ type: 'add', leftNo: '', rightNo: lnB++, left: '', right: b[j] });
        added++; j++;
      } else {
        rows.push({ type: 'del', leftNo: lnA++, rightNo: '', left: a[i], right: '' });
        removed++; i++;
      }
    }
    return { rows, added, removed };
  }

  /**
   * Check whether draft differs from latest version (or has never been published).
   */
  function hasUnpublishedChanges(prompt, state) {
    const draft = state.drafts[prompt.id];
    const versions = state.versions.filter((v) => v.promptId === prompt.id);
    if (!versions.length) return true;
    const latest = versions.reduce((a, b) => (a.versionNo > b.versionNo ? a : b));
    return draft.content !== latest.content;
  }

  /**
   * Create rich, realistic AI PM + Dify sample workspace state.
   */
  function createInitialState() {
    const snippets = [
      {
        id: 'snip_brand_tone',
        projectId: 'proj_cs',
        key: 'brand_tone',
        description: 'B端企业客服语气规范、回复结构与安全底线',
        content:
          '## 回复风格与规范\n- 保持专业、克制、解决导向的 B 端顾问口吻，避免过度热情或机械套话。\n- 结论先行，分点给出可执行步骤，单次回复控制在 300 字以内。\n- 严禁编造未上线功能、价格折扣或 SLA 承诺。\n\n{{@compliance_footer}}',
        updatedAt: '今天 14:20'
      },
      {
        id: 'snip_compliance',
        projectId: 'proj_cs',
        key: 'compliance_footer',
        description: '二级嵌套片段：隐私与合规兜底声明',
        content:
          '## 合规底线\n- 如客户消息包含手机号、API Key 或身份证号，回复中不得原样复述，需提示其已脱敏处理。\n- 涉及合同条款争议时，统一引导对接专属客户成功经理。',
        updatedAt: '昨天 18:45'
      },
      {
        id: 'snip_escalation',
        projectId: 'proj_cs',
        key: 'escalation_rule',
        description: '触发转接人工客服的 3 类高优条件',
        content:
          '## 转人工触发条件\n当满足以下任一条件时，停止自动解答，在回复末尾附带 `[HANDOFF:PRIORITY]` 标记：\n1. 客户等级为 `enterprise` 且反馈生产环境故障；\n2. 同一问题连续追问 2 轮仍未解决；\n3. 客户明确表达投诉、退款或要求人工介入。',
        updatedAt: '11月22日'
      },
      {
        id: 'snip_json_guard',
        projectId: 'proj_cs',
        key: 'json_schema_guard',
        description: '强制模型输出纯 JSON，禁止 Markdown 代码块包裹',
        content:
          '## 输出格式约束\n仅输出合法 JSON 对象，严禁包含 ```json 标记、前后解释文字或注释；布尔值使用小写 true/false。',
        updatedAt: '11月20日'
      },
      {
        id: 'snip_writing_style',
        projectId: 'proj_mp',
        key: 'writing_style',
        description: '公众号通俗写作风格：少术语、多案例、短段落',
        content:
          '## 表达要求\n- 面向普通读者写作，不堆砌行业黑话；出现专业概念必须用日常类比解释。\n- 每段不超过 3 行，适配手机端阅读节奏。\n- 所有数据与案例必须标注明确出处或注明「待核实」。',
        updatedAt: '11月21日'
      }
    ];

    const csMap = getProjectSnippetsMap(snippets, 'proj_cs');
    const mpMap = getProjectSnippetsMap(snippets, 'proj_mp');

    // Old brand_tone snapshot to demonstrate real "片段漂移提醒" on v2/v3!
    const oldBrandToneContent =
      '## 回复风格与规范\n- 保持专业、克制的 B 端顾问口吻，结论先行。\n- 单次回复控制在 350 字以内，严禁编造价格折扣。\n\n{{@compliance_footer}}';
    const csMapAtV3 = {
      ...csMap,
      brand_tone: { ...csMap.brand_tone, content: oldBrandToneContent }
    };

    const p1V1Body = `你是星云 SaaS 的智能售前顾问，负责解答客户关于 {{product_line}} 的咨询。\n\n客户信息：等级={{user_tier}}\n\n请参考知识库：\n{{#context#}}\n\n直接回答用户问题：{{#sys.query#}}`;
    const p1V2Body = `你是星云 SaaS 的资深售前顾问，专注于 {{product_line}} 产品线。\n当前客户等级：{{user_tier}}\n\n{{@brand_tone}}\n\n## 参考知识库片段\n{{#context#}}\n\n## 当前用户提问\n{{#sys.query#}}`;
    const p1V3Body = `你是星云 SaaS 的资深售前顾问，专注于 {{product_line}} 产品线。\n当前客户等级：{{user_tier}} | 所在行业：{{industry}}\n\n{{@brand_tone}}\n\n{{@escalation_rule}}\n\n## 知识库检索结果（由 Dify 注入）\n{{#context#}}\n\n## 当前用户提问\n{{#sys.query#}}\n\n请先判断意图是否命中转人工条件，再组织清晰、有依据的回答。`;
    const p1DraftBody = `你是星云 SaaS 的资深售前解决方案顾问，专注于 {{product_line}} 产品线。\n当前客户画像：等级={{user_tier}} | 行业={{industry}} | 渠道={{entry_channel}}\n\n{{@brand_tone}}\n\n{{@escalation_rule}}\n\n## 知识库检索结果（由 Dify 注入）\n{{#context#}}\n\n## 当前用户提问\n{{#sys.query#}}\n\n## 回答步骤\n1. 先判断是否命中转人工条件；若命中，按规范输出安抚话术并附带标记。\n2. 严格基于知识库事实作答，优先结合 {{industry}} 场景举例说明。\n3. 若知识库未覆盖，坦诚说明并引导预约 15 分钟产品演示。`;

    const p2V2Body = `你是工单路由分类器，请根据客户原话判断一级意图与紧急度。\n\n历史对话轮次：{{#sys.dialogue_count#}}\n待分类文本：{{ticket_text}}\n\n{{@json_schema_guard}}\n\n输出字段：{"intent": "bug|billing|feature|consult", "urgency": "P0|P1|P2", "summary": "20字内摘要"}`;

    const p3DraftBody = `你是高级客户关系专家，负责为高情绪波动的客诉起草安抚回复。\n\n客户情绪评分（1-5，5为极度愤怒）：{{emotion_score}}\n工单摘要：{{ticket_summary}}\n\n{{@brand_tone}}\n\n## 回复目标\n先共情致歉、明确责任与预计处理时效，不推诿、不辩解。`;

    const p4V1Body = `请围绕选题「{{topic}}」为「{{target_audience}}」拆解一篇 2500 字公众号深度文章大纲。\n\n{{@writing_style}}\n\n## 输出结构\n1. 3 个反常识切入点（供选）\n2. 四段式正文提纲（痛点场景 → 底层拆解 → 实操方法 → 行动建议）\n3. 需补充查证的 2 项事实数据清单`;

    const p5DraftBody = `请把下面初稿标题改写为 5 个不同风格的公众号标题（痛点型 / 反差型 / 清单型 / 故事型 / 结论型）。\n\n原标题：{{raw_title}}\n核心亮点：{{key_takeaway}}\n目标读者：{{target_audience}}`;

    const p6DraftBody = `请将以下原始会议记录整理为结构化纪要：\n- 会议结论（最多 5 条）\n- 待办事项（负责人 + 截止时间）\n- 待拍板分歧点\n\n会议主题：{{meeting_topic}}\n原始记录：\n{{raw_notes}}`;

    const p1v1Exp = expandTemplate(p1V1Body, csMapAtV3);
    const p1v2Exp = expandTemplate(p1V2Body, csMapAtV3);
    const p1v3Exp = expandTemplate(p1V3Body, csMapAtV3);
    const p2v2Exp = expandTemplate(p2V2Body, csMap);
    const p4v1Exp = expandTemplate(p4V1Body, mpMap);

    return {
      projects: [
        { id: 'proj_inbox', name: '未归类 / 草稿箱', description: '系统内置临时草稿区，不可删除', isInbox: true },
        { id: 'proj_cs', name: 'B端智能客服 Agent', description: 'Dify 生产客服工作流提示词与公共规范', isInbox: false },
        { id: 'proj_mp', name: '公众号内容助手', description: '选题拆解、标题优化与行文风格模板', isInbox: false }
      ],
      snippets,
      prompts: [
        {
          id: 'prm_router',
          projectId: 'proj_cs',
          name: '售前咨询主路由',
          description: 'Dify 主客服对话节点 System Prompt',
          liveVersionId: 'ver_router_3',
          nextVersionNo: 4,
          updatedAt: '2 分钟前',
          variables: {
            product_line: { label: '产品线名称', source: 'Dify 会话变量 / CRM', example: '星云 BI 分析版' },
            user_tier: { label: '客户等级', source: '鉴权接口透传', example: 'enterprise' },
            industry: { label: '客户所属行业', source: '表单采集字段', example: '跨境电商' },
            entry_channel: { label: '咨询来源渠道', source: '企微 / 官网气泡', example: '官网悬浮窗' },
            legacy_region: { label: '历史大区编码', source: '旧版接口（已下线）', example: 'CN-EAST' }
          }
        },
        {
          id: 'prm_classifier',
          projectId: 'proj_cs',
          name: '工单意图分类器',
          description: '前置轻量分类节点，输出结构化 JSON',
          liveVersionId: 'ver_cls_2',
          nextVersionNo: 3,
          updatedAt: '昨天 16:10',
          variables: {
            ticket_text: { label: '用户原始工单内容', source: '用户输入节点', example: '我们财务导出报表报错 502，急着结账！' }
          }
        },
        {
          id: 'prm_apology',
          projectId: 'proj_cs',
          name: '客诉安抚回复生成',
          description: '高情绪工单辅助回复草稿',
          liveVersionId: null,
          nextVersionNo: 1,
          updatedAt: '11月24日',
          variables: {
            emotion_score: { label: '情绪烈度分', source: '情绪识别节点', example: '4' },
            ticket_summary: { label: '工单摘要', source: '分类器上游输出', example: '连续两次同步失败导致报价单丢失' }
          }
        },
        {
          id: 'prm_outline',
          projectId: 'proj_mp',
          name: '深度选题大纲拆解',
          description: '公众号长文结构生成',
          liveVersionId: 'ver_out_1',
          nextVersionNo: 2,
          updatedAt: '11月21日',
          variables: {
            topic: { label: '文章核心选题', source: '手动输入', example: '为什么大多数 AI 客服上线一个月就被关掉' },
            target_audience: { label: '目标读者画像', source: '手动输入', example: '一线业务主管与 B 端产品经理' }
          }
        },
        {
          id: 'prm_title',
          projectId: 'proj_mp',
          name: '标题吸引力改写',
          description: '多风格标题头脑风暴',
          liveVersionId: null,
          nextVersionNo: 1,
          updatedAt: '11月20日',
          variables: {
            raw_title: { label: '初稿标题', source: '手动输入', example: 'Prompt 管理工具实践复盘' },
            key_takeaway: { label: '核心亮点', source: '手动输入', example: '用公共片段和版本快照把改词事故降到零' },
            target_audience: { label: '目标读者', source: '手动输入', example: 'AI 产品经理' }
          }
        },
        {
          id: 'prm_meeting',
          projectId: 'proj_inbox',
          name: '临时会议纪要提炼',
          description: '日常随手整理会议文本',
          liveVersionId: null,
          nextVersionNo: 1,
          updatedAt: '11月19日',
          variables: {
            meeting_topic: { label: '会议主题', source: '手动输入', example: 'Q4 客服工作流灰度评审' },
            raw_notes: { label: '原始记录文本', source: '粘贴', example: '1. 下周三灰度 20% 流量...' }
          }
        }
      ],
      drafts: {
        prm_router: { promptId: 'prm_router', content: p1DraftBody, baseVersionId: 'ver_router_3' },
        prm_classifier: { promptId: 'prm_classifier', content: p2V2Body, baseVersionId: 'ver_cls_2' },
        prm_apology: { promptId: 'prm_apology', content: p3DraftBody, baseVersionId: null },
        prm_outline: { promptId: 'prm_outline', content: p4V1Body, baseVersionId: 'ver_out_1' },
        prm_title: { promptId: 'prm_title', content: p5DraftBody, baseVersionId: null },
        prm_meeting: { promptId: 'prm_meeting', content: p6DraftBody, baseVersionId: null }
      },
      versions: [
        {
          id: 'ver_router_3',
          promptId: 'prm_router',
          versionNo: 3,
          note: '接入转人工规则片段，补充行业变量提升命中率',
          content: p1V3Body,
          flattened: p1v3Exp.flattened,
          snippetLock: p1v3Exp.usedSnippets,
          variables: ['product_line', 'user_tier', 'industry'],
          createdAt: '昨天 11:30'
        },
        {
          id: 'ver_router_2',
          promptId: 'prm_router',
          versionNo: 2,
          note: '抽离 brand_tone 公共片段，统一 B 端顾问语气',
          content: p1V2Body,
          flattened: p1v2Exp.flattened,
          snippetLock: p1v2Exp.usedSnippets,
          variables: ['product_line', 'user_tier'],
          createdAt: '11月20日 16:05'
        },
        {
          id: 'ver_router_1',
          promptId: 'prm_router',
          versionNo: 1,
          note: '初版上线：基础售前知识库问答',
          content: p1V1Body,
          flattened: p1v1Exp.flattened,
          snippetLock: p1v1Exp.usedSnippets,
          variables: ['product_line', 'user_tier'],
          createdAt: '11月15日 10:20'
        },
        {
          id: 'ver_cls_2',
          promptId: 'prm_classifier',
          versionNo: 2,
          note: '引入 json_schema_guard 防止输出 markdown 围栏',
          content: p2V2Body,
          flattened: p2v2Exp.flattened,
          snippetLock: p2v2Exp.usedSnippets,
          variables: ['ticket_text'],
          createdAt: '11月22日 19:00'
        },
        {
          id: 'ver_out_1',
          promptId: 'prm_outline',
          versionNo: 1,
          note: '首版可用，绑定 writing_style 公共片段',
          content: p4V1Body,
          flattened: p4v1Exp.flattened,
          snippetLock: p4v1Exp.usedSnippets,
          variables: ['topic', 'target_audience'],
          createdAt: '11月21日 09:40'
        }
      ],
      backups: [],
      syncState: {
        status: 'synced',
        lastSynced: '刚刚',
        repo: 'Jacky0316/promptloom-data',
        branch: 'main',
        tokenExpiresDays: 42
      }
    };
  }

  function copyToClipboard(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).catch(() => fallbackCopy(text));
    }
    return Promise.resolve(fallbackCopy(text));
  }

  function fallbackCopy(text) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } catch (e) {}
    document.body.removeChild(ta);
  }

  global.LoomCore = {
    escapeHtml,
    simpleHash,
    estimateTokens,
    tokenize,
    getProjectSnippetsMap,
    expandTemplate,
    extractVariables,
    detectSnippetCycle,
    renderWithExamples,
    renderHighlightedEditorHtml,
    findReverseReferences,
    detectVersionDrift,
    findMissingSnippetsForMove,
    computeLineDiff,
    hasUnpublishedChanges,
    createInitialState,
    copyToClipboard
  };
})(window);
