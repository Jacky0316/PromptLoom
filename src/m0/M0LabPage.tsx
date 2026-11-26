import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { useEffect, useRef, useState } from 'react';
import { tokenizePromptTemplate } from '../core/difyRules';
import {
  createPromptLoomEditorExtensions,
  createPromptLoomMergeView,
  type SnippetOption
} from '../editor/promptLoomCm6';
import {
  type ProbeResult,
  runAuthenticatedGithubProbes,
  runBrowserCorsProbe,
  runBrowserShaProbe
} from './githubProbes';

const DEMO_SNIPPETS: SnippetOption[] = [
  { key: 'brand_tone', description: 'B端企业客服语气规范与回复结构' },
  { key: 'compliance_footer', description: '隐私脱敏与合规兜底声明' },
  { key: 'escalation_rule', description: '转人工触发条件清单' },
  { key: 'json_schema_guard', description: '纯 JSON 输出格式约束' }
];

const INITIAL_DOC = `你是星云 SaaS 的资深售前解决方案顾问，专注于 {{product_line}} 产品线。
当前客户画像：等级={{user_tier}} | 行业={{industry}} | 非法变量示例={{客户-名称}}

{{@brand_tone}}

{{@escalation_rule}}

缺失片段检测示例：{{@missing_snippet}}

## 知识库检索结果（由 Dify 注入）
{{#context#}}

## 当前用户提问
{{#sys.query#}}
`;

const DIFF_OLD_DOC = `你是星云 SaaS 的资深售前顾问，专注于 {{product_line}} 产品线。
当前客户等级：{{user_tier}}

{{@brand_tone}}

## 知识库检索结果
{{#context#}}

## 当前用户提问
{{#sys.query#}}
`;

export function M0LabPage() {
  const editorHostRef = useRef<HTMLDivElement | null>(null);
  const editorViewRef = useRef<EditorView | null>(null);
  const mergeHostRef = useRef<HTMLDivElement | null>(null);

  const [docValue, setDocValue] = useState(INITIAL_DOC);
  const [perfMetric, setPerfMetric] = useState<string>('待测试');
  const [probes, setProbes] = useState<ProbeResult[]>([]);
  const [runningAuto, setRunningAuto] = useState(false);

  // Optional in-memory PAT test inputs (never persisted)
  const [pat, setPat] = useState('');
  const [owner, setOwner] = useState('');
  const [repo, setRepo] = useState('');
  const [runningAuth, setRunningAuth] = useState(false);
  const [authProbes, setAuthProbes] = useState<ProbeResult[]>([]);

  // Mount real CodeMirror 6 Editor
  useEffect(() => {
    if (!editorHostRef.current) return;
    const state = EditorState.create({
      doc: INITIAL_DOC,
      extensions: createPromptLoomEditorExtensions({
        getSnippets: () => DEMO_SNIPPETS,
        onChange: (next) => setDocValue(next)
      })
    });
    const view = new EditorView({ state, parent: editorHostRef.current });
    editorViewRef.current = view;
    return () => {
      view.destroy();
      editorViewRef.current = null;
    };
  }, []);

  // Mount real @codemirror/merge Side-by-Side Diff
  useEffect(() => {
    if (!mergeHostRef.current) return;
    mergeHostRef.current.innerHTML = '';
    const snippetKeys = new Set(DEMO_SNIPPETS.map((s) => s.key));
    const mv = createPromptLoomMergeView({
      parent: mergeHostRef.current,
      docA: DIFF_OLD_DOC,
      docB: INITIAL_DOC,
      getSnippetKeys: () => snippetKeys
    });
    return () => {
      mv.destroy();
    };
  }, []);

  // Run automatic unauthenticated browser probes (CORS + Browser WebCrypto SHA-1)
  useEffect(() => {
    let active = true;
    setRunningAuto(true);
    Promise.all([runBrowserCorsProbe(), runBrowserShaProbe()]).then((res) => {
      if (!active) return;
      setProbes(res);
      setRunningAuto(false);
    });
    return () => {
      active = false;
    };
  }, []);

  const run20kBenchmark = () => {
    const view = editorViewRef.current;
    if (!view) return;
    const baseChunk =
      '这是 PromptLoom 性能压测段落，包含 {{user_tier}} 变量、{{@brand_tone}} 片段与 {{#sys.query#}} Dify 引用。\n';
    const bigDoc = baseChunk.repeat(360); // ~20,000+ chars

    const tLoad0 = performance.now();
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: bigDoc }
    });
    const loadMs = performance.now() - tLoad0;

    // Measure 10 consecutive keystroke dispatches on the 20,000+ char document
    const frameTimes: number[] = [];
    for (let i = 0; i < 10; i++) {
      const t0 = performance.now();
      view.dispatch({
        changes: { from: 10 + i, to: 10 + i, insert: '测' }
      });
      frameTimes.push(performance.now() - t0);
    }
    const maxInputMs = Math.max(...frameTimes);
    const avgInputMs = frameTimes.reduce((a, b) => a + b, 0) / frameTimes.length;
    setPerfMetric(
      `文档 ${bigDoc.length.toLocaleString()} 字 · 载入 ${loadMs.toFixed(1)}ms · 单次输入均值 ${avgInputMs.toFixed(2)}ms（峰值 ${maxInputMs.toFixed(2)}ms，目标 ≤50ms）`
    );
  };

  const resetEditor = () => {
    const view = editorViewRef.current;
    if (!view) return;
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: INITIAL_DOC }
    });
  };

  const handleRunAuthProbes = async () => {
    if (!pat.trim() || !owner.trim() || !repo.trim()) return;
    setRunningAuth(true);
    const res = await runAuthenticatedGithubProbes({
      pat: pat.trim(),
      owner: owner.trim(),
      repo: repo.trim()
    });
    setAuthProbes(res);
    setRunningAuth(false);
  };

  const tokens = tokenizePromptTemplate(docValue);
  const vars = tokens.filter((t) => t.type === 'var');
  const snippets = tokens.filter((t) => t.type === 'snippet');
  const difyRefs = tokens.filter((t) => t.type === 'dify');

  return (
    <div className="min-h-screen bg-[#F2F7FD] text-[#0E1729] p-4 md:p-6">
      <div className="max-w-7xl mx-auto space-y-5">
        <header className="bg-white border border-[#DCE7F5] rounded-xl px-5 py-4 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="w-8 h-8 rounded-lg bg-gradient-to-br from-[#2563EB] to-[#0EA5E9] text-white font-mono font-extrabold text-sm grid place-items-center">
              AI
            </div>
            <div>
              <h1 className="text-lg font-bold text-[#2563EB]">PromptLoom · M0 技术验证台</h1>
              <p className="text-xs text-[#445570]">
                Vite 6 + React 19 + TypeScript Strict + CodeMirror 6 + @codemirror/merge + WebCrypto SHA-1
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2 text-xs font-mono">
            <span className="px-2.5 py-1 rounded-md bg-[#E8F1FC] text-[#1D4ED8]">
              变量 {vars.length} · 片段 {snippets.length} · Dify {difyRefs.length}
            </span>
          </div>
        </header>

        {/* Automatic Browser Probes (M0-1 CORS + M0-2 Browser WebCrypto SHA-1) */}
        <section className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {runningAuto && probes.length === 0 ? (
            <div className="col-span-2 bg-white border border-[#DCE7F5] rounded-xl p-4 text-sm text-[#445570]">
              正在浏览器中运行 CORS 与 WebCrypto SHA-1 自动探针…
            </div>
          ) : (
            probes.map((p) => (
              <article key={p.id} className="bg-white border border-[#DCE7F5] rounded-xl p-4 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="font-semibold text-sm">{p.title}</h2>
                  <span
                    className={`text-xs font-mono px-2 py-0.5 rounded font-semibold ${
                      p.status === 'pass'
                        ? 'bg-emerald-100 text-emerald-700'
                        : p.status === 'warn'
                          ? 'bg-amber-100 text-amber-800'
                          : 'bg-red-100 text-red-700'
                    }`}
                  >
                    {p.status.toUpperCase()} · {p.durationMs}ms
                  </span>
                </div>
                <p className="text-xs text-[#445570]">{p.summary}</p>
                <pre className="text-[11px] font-mono bg-[#F7FAFE] border border-[#E9F0FA] rounded-lg p-2.5 overflow-x-auto max-h-40">
                  {JSON.stringify(p.details, null, 2)}
                </pre>
              </article>
            ))
          )}
        </section>

        {/* M0-5: Real CodeMirror 6 Editor + 20k Performance Benchmark */}
        <section className="bg-white border border-[#DCE7F5] rounded-xl overflow-hidden">
          <div className="px-4 py-3 border-b border-[#E9F0FA] bg-[#F7FAFE] flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-bold">M0-5 CodeMirror 6 自定义语法高亮 + {`{{@`} 实时补全 + 2 万字压测</h2>
              <p className="text-xs text-[#445570]">
                在下方输入 <code className="font-mono">{'{{@'}</code> 可触发真实 CM6 自动补全；缺失片段标红波浪线；非法 Dify 变量标橙波浪线。
              </p>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                id="bench20kBtn"
                onClick={run20kBenchmark}
                className="px-3 py-1.5 rounded-md bg-[#2563EB] hover:bg-[#1D4ED8] text-white text-xs font-semibold cursor-pointer"
              >
                运行 2 万字输入压测
              </button>
              <button
                type="button"
                onClick={resetEditor}
                className="px-3 py-1.5 rounded-md border border-[#DCE7F5] bg-white hover:bg-[#F2F7FD] text-xs cursor-pointer"
              >
                重置示例
              </button>
            </div>
          </div>
          <div ref={editorHostRef} id="cm6EditorHost" className="h-72 border-b border-[#E9F0FA]" />
          <div className="px-4 py-2 bg-[#F7FAFE] text-xs font-mono text-[#445570] flex flex-wrap items-center justify-between gap-2">
            <span id="perfMetricText">压测结果：{perfMetric}</span>
            <span>字符数：{docValue.length}</span>
          </div>
        </section>

        {/* M0-5b: Real @codemirror/merge Side-by-Side Diff */}
        <section className="bg-white border border-[#DCE7F5] rounded-xl overflow-hidden">
          <div className="px-4 py-3 border-b border-[#E9F0FA] bg-[#F7FAFE]">
            <h2 className="text-sm font-bold">M0-5b @codemirror/merge 并排 Diff（复用同一语法高亮扩展）</h2>
          </div>
          <div ref={mergeHostRef} id="cm6MergeHost" className="max-h-80 overflow-y-auto" />
        </section>

        {/* Optional In-Memory PAT Live Probe Runner (M0-1 auth / M0-3 / M0-4) */}
        <section className="bg-white border border-[#DCE7F5] rounded-xl p-4 space-y-3">
          <div>
            <h2 className="text-sm font-bold">M0-1/3/4 私有仓库实盘探针（可选 · PAT 仅驻留内存不落盘）</h2>
            <p className="text-xs text-[#445570]">
              填入测试用私有仓库与单仓库 Fine-grained PAT，一键实测：到期响应头可见性、空库初始化、单 Commit 原子提交 + 远端 SHA 核对、422 乐观并发拦截、GraphQL 10/25/50 别名批量压测。
            </p>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-4 gap-2">
            <input
              type="text"
              placeholder="GitHub Owner（如 Jacky0316）"
              value={owner}
              onChange={(e) => setOwner(e.target.value)}
              className="px-3 py-1.5 rounded-md border border-[#DCE7F5] text-xs"
            />
            <input
              type="text"
              placeholder="测试私有仓库名"
              value={repo}
              onChange={(e) => setRepo(e.target.value)}
              className="px-3 py-1.5 rounded-md border border-[#DCE7F5] text-xs"
            />
            <input
              type="password"
              placeholder="Fine-grained PAT（不落盘）"
              value={pat}
              onChange={(e) => setPat(e.target.value)}
              className="px-3 py-1.5 rounded-md border border-[#DCE7F5] text-xs"
            />
            <button
              type="button"
              disabled={runningAuth || !pat || !owner || !repo}
              onClick={handleRunAuthProbes}
              className="px-3 py-1.5 rounded-md bg-[#2563EB] disabled:opacity-45 text-white text-xs font-semibold cursor-pointer"
            >
              {runningAuth ? '正在实测…' : '运行私有库实盘探针'}
            </button>
          </div>
          {authProbes.length > 0 && (
            <div className="space-y-2 pt-2">
              {authProbes.map((r) => (
                <div key={r.id} className="border border-[#E9F0FA] rounded-lg p-3 bg-[#F7FAFE]">
                  <div className="flex justify-between text-xs font-semibold">
                    <span>{r.title}</span>
                    <span>
                      {r.status.toUpperCase()} · {r.durationMs}ms
                    </span>
                  </div>
                  <p className="text-xs text-[#445570] mt-1">{r.summary}</p>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
