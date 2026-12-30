import { test, expect, beforeEach, afterEach, mock } from "bun:test";
import { render, screen, fireEvent, waitFor, act, within } from "@testing-library/react";
import { SYSTEM_PROJECT_ID } from "@wa-pi/shared";
import { McpPage } from "../src/components/mcp/McpPage";
import { useMcpStore } from "../src/store/mcp";
import { useProjectsStore } from "../src/store/projects";

// 页面里唯一会发请求的是「保存配置」与「项目级开关真值回读」。
// mock 掉 api-client：既避免 happy-dom 对相对 URL 抛 NotSupportedError，
// 也能让「400 字段级错误绑到表单」与「开关真值回读端点」这两条链路被测到。
let postImpl: (path: string, body?: unknown) => Promise<unknown> = () =>
  Promise.resolve({ ok: true });
/** 记录 GET 路径：用于断言开关真值回读打的是哪个端点 */
const getCalls: string[] = [];

mock.module("../src/api-client", () => ({
  api: {
    get: (path: string) => {
      getCalls.push(path);
      return Promise.resolve(null);
    },
    post: (path: string, body?: unknown) => postImpl(path, body),
    put: () => Promise.resolve({}),
    del: () => Promise.resolve({}),
  },
}));

beforeEach(() => {
  postImpl = () => Promise.resolve({ ok: true });
  getCalls.length = 0;
  useMcpStore.setState({
    servers: [],
    stale: false,
    probing: false,
    note: undefined,
    selectedProjectId: null,
    searchQuery: "",
    loading: false,
    projectScopeEnabled: null,
    serverStatuses: {},
    toolCounts: {},
    toolsCache: {},
    loadingTools: {},
    testingServers: {},
    errors: {},
    loginStates: {},
    // 组件 mount 时 useEffect 会调用 load()，它内部会置 loading:true 并发请求。
    // 测试里不关心真实加载链路，stub 掉以避免 loading 阻塞渲染。
    load: () => {},
  });
  useProjectsStore.setState({
    projects: [{ id: "p1", name: "测试项目", cwd: "/tmp/test", createdAt: 1 }],
    currentProjectId: "p1",
  } as any);
});

// beforeEach 把 mcp store 的 load action stub 成空函数，zustand store 是进程级单例，
// 不还原会泄漏给后面跑的测试文件（如 store-mcp.test.ts）——恢复初始 state（含原始 action）
afterEach(() => {
  useMcpStore.setState(useMcpStore.getInitialState(), true);
});

test("渲染标题和工具栏", () => {
  render(<McpPage />);
  expect(screen.getByText("🔌 MCP 连接器")).toBeTruthy();
  expect(screen.getByTestId("mcp-add-button")).toBeTruthy();
  expect(screen.getByTestId("mcp-scope-select")).toBeTruthy();
});

test("空列表显示空态", () => {
  render(<McpPage />);
  expect(screen.getByTestId("mcp-empty")).toBeTruthy();
});

test("点击 + 手动添加 展开表单", () => {
  render(<McpPage />);
  fireEvent.click(screen.getByTestId("mcp-add-button"));
  expect(screen.getByTestId("mcp-form")).toBeTruthy();
});

test("搜索过滤列表", () => {
  useMcpStore.setState({
    servers: [
      { name: "chrome-devtools", command: "npx" },
      { name: "figma", url: "http://localhost:3845/mcp" },
    ],
  });
  render(<McpPage />);
  expect(screen.getByText(/chrome-devtools/)).toBeTruthy();
  expect(screen.getByText(/figma/)).toBeTruthy();

  const searchInput = screen.getByTestId("mcp-search");
  fireEvent.change(searchInput, { target: { value: "figma" } });
  expect(screen.queryByText(/chrome-devtools/)).toBeNull();
  expect(screen.getByText(/figma/)).toBeTruthy();
});

test("作用域切换", () => {
  render(<McpPage />);
  fireEvent.click(screen.getByTestId("mcp-scope-select"));
  expect(screen.getByTestId("mcp-scope-option-global")).toBeTruthy();
  expect(screen.getByTestId("mcp-scope-option-project-p1")).toBeTruthy();
});

// ===== 编辑/新增表单应以模态弹窗形式打开 =====

test("点击 + 手动添加 在模态弹窗中打开空表单", () => {
  render(<McpPage />);
  fireEvent.click(screen.getByTestId("mcp-add-button"));
  const modal = screen.getByTestId("mcp-form-modal");
  expect(within(modal).getByTestId("mcp-form")).toBeTruthy();
  expect((screen.getByTestId("mcp-form-name") as HTMLInputElement).value).toBe(
    "",
  );
  // 新 server 默认「脚本调用」（2026-12-14 裁决，取代规格 §4.2 旧默认 direct）
  expect(
    (screen.getByTestId("mcp-form-exposure") as HTMLSelectElement).value,
  ).toBe("codemode");
});

test("点击编辑在模态弹窗中打开表单并预填服务器配置", () => {
  useMcpStore.setState({
    servers: [{ name: "dbx", command: "dbx-mcp-server", args: ["serve"] }],
    serverStatuses: { dbx: "connected" },
  });
  render(<McpPage />);
  fireEvent.click(screen.getByTestId("mcp-edit-dbx"));
  const modal = screen.getByTestId("mcp-form-modal");
  expect(within(modal).getByTestId("mcp-form")).toBeTruthy();
  expect((screen.getByTestId("mcp-form-name") as HTMLInputElement).value).toBe(
    "dbx",
  );
});

test("点击遮罩不关闭表单弹窗（防误触丢输入）", () => {
  render(<McpPage />);
  fireEvent.click(screen.getByTestId("mcp-add-button"));
  expect(screen.getByTestId("mcp-form-modal")).toBeTruthy();
  fireEvent.click(screen.getByTestId("modal-overlay"));
  expect(screen.getByTestId("mcp-form")).toBeTruthy();
});

test("编辑/新增未打开时页面不渲染表单（不再是内联常驻）", () => {
  useMcpStore.setState({
    servers: [{ name: "dbx", command: "dbx-mcp-server" }],
  });
  render(<McpPage />);
  expect(screen.queryByTestId("mcp-form-modal")).toBeNull();
});

// ===== 授权成功后卡片必须自己变绿（不靠手点「连接测试」）=====
//
// 用户场景：授权前点过「连接测试」→ needs-auth/error 落进 serverStatuses → 卡片「连接失败」；
// 授权成功 → kernel 广播 mcp:probe(connected) + mcp:changed → 卡片必须自己变「已连接 · 6 工具」，
// 而不是要用户再手点一次测试。
test("授权成功后 mcp:probe 到达 → 卡片从「连接失败」自动变为「已连接 · N 工具」", () => {
  useMcpStore.setState({
    servers: [{ name: "hlk", url: "https://x/mcp", state: "failed" }],
    serverStatuses: { hlk: "error" },
    errors: { hlk: "401 Unauthorized" },
  });
  render(<McpPage />);
  expect(screen.getByTestId("mcp-state-hlk").textContent).toContain("连接失败");

  act(() => {
    useMcpStore.getState().applyProbe({
      type: "mcp:probe",
      serverName: "hlk",
      state: "connected",
      tools: ["a", "b", "c", "d", "e", "f"],
      signedIn: true,
    });
  });
  const badge = screen.getByTestId("mcp-state-hlk");
  expect(badge.textContent).toContain("已连接");
  expect(badge.textContent).toContain("6 工具");
  // 旧错误详情必须消失（它属于授权前那次测试）
  expect(screen.queryByTestId("mcp-error-hlk")).toBeNull();
});

// ===== state 渲染（pi 原始串）=====

test("disabled 的 server 卡片显示「已停用」，不是错误样式", () => {
  useMcpStore.setState({
    servers: [{ name: "off-svr", command: "echo", state: "disabled" }],
  });
  render(<McpPage />);
  const badge = screen.getByTestId("mcp-state-off-svr");
  expect(badge.textContent).toContain("已停用");
  expect(badge.getAttribute("data-tone")).toBe("neutral");
});

test("needs-auth 的 server 提示需登录", () => {
  useMcpStore.setState({
    servers: [{ name: "auth-svr", url: "https://x/mcp", state: "needs-auth" }],
  });
  render(<McpPage />);
  expect(screen.getByTestId("mcp-state-auth-svr").textContent).toContain("需登录");
  expect(screen.getByTestId("mcp-needs-auth-auth-svr").textContent).toContain(
    "需要登录",
  );
});

test("连接测试结果是 needs-auth → 卡片显示「需登录」，不是「连接失败」", () => {
  useMcpStore.setState({
    servers: [{ name: "auth-test", url: "https://x/mcp", state: "failed" }],
  });
  useMcpStore.getState().setTestResult({
    type: "mcp:testResult",
    serverName: "auth-test",
    success: false,
    status: "needs-auth",
  });
  render(<McpPage />);
  const badge = screen.getByTestId("mcp-state-auth-test");
  expect(badge.textContent).toContain("需登录");
  expect(badge.textContent).not.toContain("连接失败");
});

test("pi 未报状态的 server 显示「状态未知」", () => {
  useMcpStore.setState({
    servers: [{ name: "unknown-svr", command: "echo" }],
  });
  render(<McpPage />);
  expect(screen.getByTestId("mcp-state-unknown-svr").textContent).toContain(
    "状态未知",
  );
});

// ===== stale / note =====

test("首轮状态探测进行中（stale 骨架）不显示「状态未知」横幅", () => {
  useMcpStore.setState({
    stale: true,
    probing: true,
    servers: [{ name: "dbx", command: "echo" }],
  });
  render(<McpPage />);
  expect(screen.queryByTestId("mcp-stale-banner")).toBeNull();
});

test("清单 stale 时显示「状态未知」横幅，未探测的卡片不把缓存旧状态当最新", () => {
  useMcpStore.setState({
    stale: true,
    probing: false,
    // 骨架清单不带运行态（state 缺省）——stale 下 state 有值只可能来自探测广播的新鲜值
    servers: [{ name: "dbx", command: "echo" }],
  });
  render(<McpPage />);
  expect(screen.getByTestId("mcp-stale-banner").textContent).toContain(
    "状态未知",
  );
  expect(screen.getByTestId("mcp-state-dbx").textContent).toContain("状态未知");
});

test("stale 下已探测台（probe 广播的新鲜 state）放行真实状态，不当「状态未知」", () => {
  useMcpStore.setState({
    stale: true,
    probing: false,
    servers: [{ name: "dbx", command: "echo", state: "connected" }],
  });
  render(<McpPage />);
  expect(screen.getByTestId("mcp-stale-banner").textContent).toContain(
    "状态未知",
  );
  // 已探测台的状态是 probe 广播写入的新鲜值（applyProbe 逐台亮灯），照常显示
  expect(screen.getByTestId("mcp-state-dbx").textContent).toContain("已连接");
});

test("项目未受信（pi 的 note）时提示配置未被加载", () => {
  useMcpStore.setState({
    note: "…/.pi/mcp.json is ignored because the project is not trusted.",
    servers: [{ name: "dbx", command: "echo" }],
  });
  render(<McpPage />);
  expect(screen.getByTestId("mcp-note-banner").textContent).toContain(
    ".pi/mcp.json",
  );
});

test("收到不带 note 的 mcp:changed 广播后说明横幅仍在（保存不会抹掉「配置被忽略」的解释）", () => {
  useMcpStore.setState({
    selectedProjectId: "p1",
    note: "…/.pi/mcp.json is ignored because the project is not trusted.",
    servers: [{ name: "dbx", command: "echo" }],
  });
  render(<McpPage />);
  expect(screen.getByTestId("mcp-note-banner")).toBeTruthy();

  // 保存 / 删除后的广播
  act(() => {
    useMcpStore.getState().setServers({
      type: "mcp:changed",
      projectId: "p1",
      servers: [{ name: "dbx", command: "echo" }],
    });
  });
  expect(screen.getByTestId("mcp-note-banner")).toBeTruthy();
});

test("切换作用域后卡片不再显示另一作用域的同名测试结果（而是 pi 报的 state）", () => {
  useMcpStore.setState({
    selectedProjectId: null,
    servers: [{ name: "dbx", command: "echo" }],
    serverStatuses: { dbx: "connected" },
    toolCounts: { dbx: 7 },
  });
  render(<McpPage />);
  expect(screen.getByTestId("mcp-state-dbx").textContent).toContain("已连接");

  // 切到项目 p1：项目里那台同名 dbx 实际是 failed
  act(() => {
    useMcpStore.getState().setSelectedProjectId("p1");
    useMcpStore.setState({
      servers: [{ name: "dbx", command: "echo", state: "failed" }],
    });
  });
  const badge = screen.getByTestId("mcp-state-dbx");
  expect(badge.textContent).toContain("连接失败");
  expect(badge.textContent).not.toContain("7 工具");
});

// ===== 项目级 MCP 作用域开关 =====

test("默认工作区（__system__）不渲染项目级 MCP 开关（它本就无法开启）", () => {
  useProjectsStore.setState({
    projects: [
      { id: SYSTEM_PROJECT_ID, name: "默认工作区", cwd: "/workdir", createdAt: 0 },
      { id: "p1", name: "测试项目", cwd: "/tmp/test", createdAt: 1 },
    ],
    currentProjectId: SYSTEM_PROJECT_ID,
  } as any);
  useMcpStore.setState({ selectedProjectId: SYSTEM_PROJECT_ID });
  render(<McpPage />);
  // 默认工作区没有项目语义，kernel 写侧直接 400 → 开关点不动，就不该画出来误导
  expect(screen.queryByTestId("mcp-project-scope-switch")).toBeNull();
  expect(screen.queryByTestId("mcp-project-scope-row")).toBeNull();
});

test("选中普通项目时项目级 MCP 开关可用，初值来自 trust.json 真值（已开）", () => {
  useMcpStore.setState({ selectedProjectId: "p1", projectScopeEnabled: true });
  render(<McpPage />);
  const sw = screen.getByTestId("mcp-project-scope-switch") as HTMLButtonElement;
  expect(sw.disabled).toBe(false);
  expect(sw.getAttribute("data-on")).toBe("true");
  expect(sw.getAttribute("data-unset")).toBe("false"); // 显式 true ≠ 未设置
  // 非置灰分支的 title 必须是 projectScopeHint（两分支写反要能红）
  expect(
    screen.getByTestId("mcp-project-scope-row").getAttribute("title"),
  ).toContain("标记为受信任");
});

test("真值为未设置（null）时不谎报「已开」：data-unset 标记未设置、说明挂在 tooltip（缺口①回归）", () => {
  // pi 的 note（项目未受信）**不再**被当成开关初值：note 出现时 trust.json 里可能一条都没有
  useMcpStore.setState({
    selectedProjectId: "p1",
    projectScopeEnabled: null,
    note: "…/.pi/mcp.json is ignored because the project is not trusted.",
  });
  render(<McpPage />);
  const sw = screen.getByTestId("mcp-project-scope-switch") as HTMLButtonElement;
  expect(sw.getAttribute("data-on")).toBe("false");
  expect(sw.getAttribute("data-unset")).toBe("true");
  // 顶栏小字已去掉（用户要求）：「未设置」这件事由开关的 data-unset 承载，
  // 入口说明挪到 row 的 title（与「已开」同一分支文案，可区分于置灰分支）
  expect(
    screen.getByTestId("mcp-project-scope-row").getAttribute("title"),
  ).toContain("标记为受信任");
});

test("真值为显式关闭（false）时是「关」而不是「未设置」", () => {
  useMcpStore.setState({ selectedProjectId: "p1", projectScopeEnabled: false });
  render(<McpPage />);
  const sw = screen.getByTestId("mcp-project-scope-switch") as HTMLButtonElement;
  expect(sw.getAttribute("data-on")).toBe("false");
  expect(sw.getAttribute("data-unset")).toBe("false"); // 显式关闭 ≠ 未设置
});

test("选中具体项目时回读开关真值；全局 / 默认工作区不回读", async () => {
  useMcpStore.setState({ selectedProjectId: "p1" });
  render(<McpPage />);
  await waitFor(() =>
    expect(getCalls).toContain("/api/mcp/project-scope?projectId=p1"),
  );

  getCalls.length = 0;
  // 默认工作区没有项目级作用域（kernel 写侧 400），不回读
  await act(async () => {
    useMcpStore.setState({ selectedProjectId: SYSTEM_PROJECT_ID });
  });
  expect(getCalls).toEqual([]);
});

test("点击开关保存成功后就地更新真值（不再靠 note 推断）且 POST body 不变", async () => {
  const posts: unknown[] = [];
  postImpl = (path: string, body?: unknown) => {
    posts.push({ path, body });
    return Promise.resolve({ ok: true, enabled: true });
  };
  useMcpStore.setState({ selectedProjectId: "p1", projectScopeEnabled: false });
  render(<McpPage />);

  await act(async () => {
    fireEvent.click(screen.getByTestId("mcp-project-scope-switch"));
  });

  expect(posts).toEqual([
    {
      path: "/api/mcp/project-scope",
      body: { projectId: "p1", enabled: true },
    },
  ]);
  expect(useMcpStore.getState().projectScopeEnabled).toBe(true);
  expect(
    (screen.getByTestId("mcp-project-scope-switch") as HTMLButtonElement).getAttribute(
      "data-on",
    ),
  ).toBe("true");
});

test("选中全局作用域时不显示项目级 MCP 开关（它是项目维度的）", () => {
  render(<McpPage />);
  expect(screen.queryByTestId("mcp-project-scope-switch")).toBeNull();

  // 打开菜单后依然没有开关：覆盖「菜单里藏一份开关、并顺手去掉可见性守卫」这种回归
  fireEvent.click(screen.getByTestId("mcp-scope-select"));
  expect(screen.getByTestId("mcp-scope-menu")).toBeTruthy();
  expect(screen.queryByTestId("mcp-project-scope-switch")).toBeNull();
});

test("项目级开关在顶栏、无需打开作用域下拉即可操作，且位于「+ 手动添加」左侧（防止被挪回下拉菜单）", async () => {
  useMcpStore.setState({ selectedProjectId: "p1", projectScopeEnabled: false });
  render(<McpPage />);

  // 护栏 1：不点 mcp-scope-select（下拉保持关闭）就能拿到并操作开关
  expect(screen.queryByTestId("mcp-scope-menu")).toBeNull();
  const sw = screen.getByTestId("mcp-project-scope-switch") as HTMLButtonElement;
  await act(async () => {
    fireEvent.click(sw);
  });
  expect(useMcpStore.getState().projectScopeEnabled).toBe(true);

  // 护栏 2：开关在顶栏容器内（within 找不到会抛错），且 DOM 顺序在添加按钮之前
  const toolbar = screen.getByTestId("mcp-add-button").parentElement as HTMLElement;
  const order = [
    "mcp-scope-select",
    "mcp-search",
    "mcp-project-scope-switch",
    "mcp-add-button",
  ].map((id) => within(toolbar).getByTestId(id));
  const precedes = (a: Element, b: Element) =>
    (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
  expect(precedes(order[0], order[1])).toBe(true);
  expect(precedes(order[1], order[2])).toBe(true);
  expect(precedes(order[2], order[3])).toBe(true);

  // 护栏 3：菜单里不得出现开关副本（打开菜单后菜单内无开关）
  fireEvent.click(screen.getByTestId("mcp-scope-select"));
  expect(
    within(screen.getByTestId("mcp-scope-menu")).queryByTestId(
      "mcp-project-scope-switch",
    ),
  ).toBeNull();
});

// ===== 保存：400 字段级错误留在表单里 =====

test("保存被 400 拒绝时错误绑到字段且弹窗不关闭", async () => {
  postImpl = () =>
    Promise.reject(
      Object.assign(new Error("服务器名非法"), {
        errors: [{ field: "name", message: "只允许字母、数字、下划线与连字符" }],
      }),
    );
  useMcpStore.setState({
    servers: [{ name: "dbx", command: "dbx-mcp-server" }],
  });
  render(<McpPage />);
  fireEvent.click(screen.getByTestId("mcp-edit-dbx"));
  fireEvent.click(screen.getByTestId("mcp-form-save"));
  expect(await screen.findByTestId("mcp-form-error-name")).toBeTruthy();
  expect(screen.getByTestId("mcp-form-modal")).toBeTruthy();
});

test("保存成功才关闭弹窗", async () => {
  useMcpStore.setState({
    servers: [{ name: "dbx", command: "dbx-mcp-server" }],
  });
  render(<McpPage />);
  fireEvent.click(screen.getByTestId("mcp-edit-dbx"));
  // 保存是异步的（等 POST 回来才关闭）：用 act 把 pending 的 Promise 链一起刷完
  await act(async () => {
    fireEvent.click(screen.getByTestId("mcp-form-save"));
  });
  expect(screen.queryByTestId("mcp-form-modal")).toBeNull();
});

// ===== OAuth 登录 / 登出（规格 F19/F20）=====

test("HTTP 且未登录的 server 显示登录按钮；点它按当前作用域 POST /api/mcp/login", async () => {
  const posts: unknown[] = [];
  postImpl = (path: string, body?: unknown) => {
    posts.push({ path, body });
    return Promise.resolve({ ok: true });
  };
  useMcpStore.setState({
    selectedProjectId: "p1",
    servers: [
      { name: "remote", url: "https://host/mcp", state: "needs-auth", signedIn: false },
      { name: "local", command: "echo", state: "connected" },
    ],
  });
  render(<McpPage />);

  // stdio 服务器没有 OAuth：不给登录入口
  expect(screen.getByTestId("mcp-login-remote")).toBeTruthy();
  expect(screen.queryByTestId("mcp-login-local")).toBeNull();
  expect(screen.queryByTestId("mcp-logout-remote")).toBeNull();

  await act(async () => {
    fireEvent.click(screen.getByTestId("mcp-login-remote"));
  });
  expect(posts).toEqual([
    {
      path: "/api/mcp/login",
      body: { serverName: "remote", timeoutSec: 300, projectId: "p1" },
    },
  ]);
});

test("已登录的 HTTP server 显示登出按钮；点它 POST /api/mcp/logout", async () => {
  const posts: unknown[] = [];
  postImpl = (path: string, body?: unknown) => {
    posts.push({ path, body });
    return Promise.resolve({ ok: true });
  };
  useMcpStore.setState({
    servers: [{ name: "remote", url: "https://host/mcp", signedIn: true }],
  });
  render(<McpPage />);

  expect(screen.getByTestId("mcp-logout-remote")).toBeTruthy();
  expect(screen.queryByTestId("mcp-login-remote")).toBeNull();

  await act(async () => {
    fireEvent.click(screen.getByTestId("mcp-logout-remote"));
  });
  expect(posts).toEqual([
    { path: "/api/mcp/logout", body: { serverName: "remote", projectId: undefined } },
  ]);
});

test("登录进行中：卡片显示授权 URL（pi 已自己打开浏览器，这里只展示）", () => {
  useMcpStore.setState({
    servers: [{ name: "remote", url: "https://host/mcp", signedIn: false }],
    loginStates: {
      remote: { pending: true, url: "http://127.0.0.1:59998/authorize?client_id=x" },
    },
  });
  render(<McpPage />);
  expect(screen.getByTestId("mcp-login-url-remote").textContent).toBe(
    "http://127.0.0.1:59998/authorize?client_id=x",
  );
});

test("内置条目置顶显示（builtin 排最前，其余保持原序）", () => {
  useMcpStore.setState({
    servers: [
      { name: "dbx", type: "stdio", command: "/x", enabled: true },
      { name: "z-other", type: "stdio", command: "/y", enabled: true },
      {
        name: "agent-browser",
        type: "stdio",
        command: "/z",
        enabled: true,
        builtin: true,
      },
    ],
  } as any);
  render(<McpPage />);
  const ids = screen
    .getAllByTestId(/^mcp-card-/)
    .map((el) => el.getAttribute("data-testid"));
  expect(ids).toEqual([
    "mcp-card-agent-browser",
    "mcp-card-dbx",
    "mcp-card-z-other",
  ]);
});
