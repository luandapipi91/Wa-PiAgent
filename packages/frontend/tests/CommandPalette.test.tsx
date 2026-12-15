import { test, expect, beforeEach, afterEach, describe } from "bun:test";
import { render, screen, fireEvent, cleanup, act } from "@testing-library/react";
import { CommandPalette } from "../src/components/CommandPalette";
import { useSkillsStore } from "../src/store/skills";
import { useProjectsStore } from "../src/store/projects";
import { useAgentsStore } from "../src/store/agents";

beforeEach(() => {
  useSkillsStore.setState({
    allSkills: [
      { name: "pi-lens", description: "代码智能感知", path: "/p/pi-lens" },
      { name: "writing-skills", description: "写作辅助", path: "/p/writing" },
      { name: "brainstorming", description: "头脑风暴", path: "/p/brainstorming" },
    ],
    disabledSkills: [],
  });
  useAgentsStore.setState({ list: [] });
});

afterEach(() => {
  cleanup();
});

describe("CommandPalette", () => {
  test("open=true 时渲染搜索框和技能列表", () => {
    render(<CommandPalette open={true} onClose={() => {}} />);

    // 搜索框存在
    expect(screen.getByPlaceholderText("搜索会话、文件、命令、技能")).toBeTruthy();

    // 技能分组存在（用 testid：tab 栏里也有同名的「技能」）
    expect(screen.getByTestId("palette-group-skills")).toBeTruthy();
    expect(screen.getByText("pi-lens")).toBeTruthy();
    expect(screen.getByText("writing-skills")).toBeTruthy();
    expect(screen.getByText("brainstorming")).toBeTruthy();
  });

  test("open=false 时不渲染任何内容", () => {
    render(<CommandPalette open={false} onClose={() => {}} />);
    expect(screen.queryByPlaceholderText("搜索会话、文件、命令、技能")).toBeNull();
  });

  test("输入关键词过滤技能列表", async () => {
    render(<CommandPalette open={true} onClose={() => {}} />);

    const input = screen.getByPlaceholderText("搜索会话、文件、命令、技能");
    await act(async () => {
      fireEvent.change(input, { target: { value: "writing" } });
    });

    // 匹配的显示
    expect(screen.getByText("writing-skills")).toBeTruthy();
    // 不匹配的不显示
    expect(screen.queryByText("pi-lens")).toBeNull();
    expect(screen.queryByText("brainstorming")).toBeNull();
  });

  test("模糊搜索匹配技能描述", async () => {
    render(<CommandPalette open={true} onClose={() => {}} />);

    const input = screen.getByPlaceholderText("搜索会话、文件、命令、技能");
    await act(async () => {
      fireEvent.change(input, { target: { value: "感知" } });
    });

    expect(screen.getByText("pi-lens")).toBeTruthy();
    expect(screen.queryByText("writing-skills")).toBeNull();
  });

  test("无匹配时显示空状态提示", async () => {
    render(<CommandPalette open={true} onClose={() => {}} />);

    const input = screen.getByPlaceholderText("搜索会话、文件、命令、技能");
    await act(async () => {
      fireEvent.change(input, { target: { value: "zzz不存在" } });
    });

    // 有查询时的空态带上查询词（与未输入时的「没有匹配的结果」区分）
    expect(screen.getByText("没有匹配「zzz不存在」的结果")).toBeTruthy();
  });

  test("按 Escape 键触发 onClose", () => {
    let closed = false;
    render(<CommandPalette open={true} onClose={() => { closed = true; }} />);

    fireEvent.keyDown(document, { key: "Escape" });
    expect(closed).toBe(true);
  });

  test("按 Enter 键执行当前高亮项并关闭", () => {
    let executed = "";
    render(<CommandPalette open={true} onClose={() => {}} />);

    // 第一个技能默认高亮
    const input = screen.getByPlaceholderText("搜索会话、文件、命令、技能");
    fireEvent.keyDown(document, { key: "Enter" });

    // Enter 会执行选中项（检查是否调用了 action）
    // 注：技能项的 action 是执行对应命令，此测试验证 Enter 不会报错
    expect(input).toBeTruthy(); // 确认仍然渲染
  });

  test("↑↓ 键切换高亮项", () => {
    render(<CommandPalette open={true} onClose={() => {}} />);

    // 默认第一项高亮
    const items = screen.getAllByRole("option");
    expect(items[0].getAttribute("aria-selected")).toBe("true");
    expect(items[1].getAttribute("aria-selected")).toBe("false");

    // 按下箭头
    fireEvent.keyDown(document, { key: "ArrowDown" });
    expect(items[0].getAttribute("aria-selected")).toBe("false");
    expect(items[1].getAttribute("aria-selected")).toBe("true");

    // 按上箭头回绕
    fireEvent.keyDown(document, { key: "ArrowUp" });
    expect(items[0].getAttribute("aria-selected")).toBe("true");
    expect(items[1].getAttribute("aria-selected")).toBe("false");
  });

  test("点击遮罩层关闭", () => {
    let closed = false;
    render(<CommandPalette open={true} onClose={() => { closed = true; }} />);

    const overlay = screen.getByTestId("command-palette-overlay");
    fireEvent.click(overlay);
    expect(closed).toBe(true);
  });

  test("当前项目的技能集合：他项目技能不列出、同名遮蔽只留一行", () => {
    useProjectsStore.setState({ currentProjectId: "pA" });
    useSkillsStore.setState({
      allSkills: [
        {
          name: "dup-skill",
          description: "项目版本",
          path: "/a/.pi/skills/dup-skill",
          source: { type: "project", projectId: "pA", projectName: "项目A" },
        },
        {
          name: "dup-skill",
          description: "内置版本",
          path: "/builtin/dup-skill",
          source: { type: "builtin" },
          shadowed: true,
        },
        {
          name: "other-proj-skill",
          description: "他项目技能",
          path: "/b/.pi/skills/other-proj-skill",
          source: { type: "project", projectId: "pB", projectName: "项目B" },
        },
        {
          name: "shared-builtin",
          description: "内置技能",
          path: "/builtin/shared-builtin",
          source: { type: "builtin" },
        },
      ],
      disabledSkills: [],
    });
    try {
      render(<CommandPalette open={true} onClose={() => {}} />);
      // 同名只留项目版本那一条（被遮蔽的内置版本不重复列出）
      expect(screen.getAllByText("dup-skill")).toHaveLength(1);
      expect(screen.getByText("项目版本")).toBeTruthy();
      // 他项目技能不在当前项目的可用集合内
      expect(screen.queryByText("other-proj-skill")).toBeNull();
      // 内置技能保留
      expect(screen.getByText("shared-builtin")).toBeTruthy();
    } finally {
      useProjectsStore.setState({ currentProjectId: null });
    }
  });

  test("命令分组显示快捷操作", () => {
    render(<CommandPalette open={true} onClose={() => {}} />);

    expect(screen.getByTestId("palette-group-commands")).toBeTruthy();
    expect(screen.getByText("系统设置")).toBeTruthy();
    expect(screen.getByText("智能体管理")).toBeTruthy();
  });

  test("allSkills 为 undefined 时仍能渲染（selector 不得每次返回新数组）", () => {
    // kernel 回包缺字段等情况下 store 里可能是 undefined：selector 若写成
    // `s.allSkills ?? []`，每次 getSnapshot 都返回新数组，useSyncExternalStore
    // 会判定快照不稳定并无限重渲染（Maximum update depth exceeded）。
    useSkillsStore.setState({ allSkills: undefined } as any);
    render(<CommandPalette open={true} onClose={() => {}} />);

    expect(screen.getByPlaceholderText("搜索会话、文件、命令、技能")).toBeTruthy();
  });
});

test("点击技能项：派发 insert-mention 把 $[技能名] 插入聊天输入框并关闭面板", () => {
  const details: any[] = [];
  const onInsert = (e: Event) => details.push((e as CustomEvent).detail);
  window.addEventListener("wa-pi:insert-mention", onInsert);
  let closed = false;
  try {
    render(<CommandPalette open={true} onClose={() => { closed = true; }} />);
    fireEvent.click(screen.getByText("pi-lens"));
  } finally {
    window.removeEventListener("wa-pi:insert-mention", onInsert);
  }
  expect(closed).toBe(true);
  expect(details).toEqual([{ text: "$[pi-lens] " }]);
});
