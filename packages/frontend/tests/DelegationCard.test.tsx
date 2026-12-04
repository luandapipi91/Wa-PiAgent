// DelegationCard 组件测试：样式 C 卡片的渲染契约与点击行为。
// happy-dom 不计算 CSS（hover 类名只断言存在于 class），行为断言靠点击触发回调。
import { test, expect, afterEach, mock } from "bun:test";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { DelegationCard } from "../src/components/delegation/DelegationCard";
import type { DelegationDraft } from "../src/store/composer-prefs";

afterEach(() => cleanup());

const baseDraft: DelegationDraft = {
	id: "d1",
	agent: "Explore",
	agentLabel: "探索者",
	task: "修复 bug",
	model: "prov/m1",
	thinking: "high",
	attachRounds: 3,
	attachments: [],
};

test("渲染：智能体名：任务（单行省略类）、pill：模型/思考/附带；有附件时出现 📎 N", () => {
	// 场景 A：模型/思考有值、附带 3 轮、无附件 → 无 📎 pill
	const { rerender } = render(
		<DelegationCard draft={baseDraft} onEdit={mock()} onRemove={mock()} />,
	);
	const titleEl = screen.getByTestId("delegation-card-title");
	expect(titleEl.textContent).toBe("探索者：修复 bug");
	expect(titleEl.className).toContain("truncate");
	// pill：模型短名（prov/m1 → m1）/ 思考档位 / 附带轮数
	const card = screen.getByTestId("delegation-card");
	expect(card.textContent).toContain("m1");
	expect(card.textContent).toContain("high");
	expect(card.textContent).toContain("附带 3 轮");
	expect(card.textContent).not.toContain("📎");
	// 左侧印章红竖条（bg-brand）+ 圆形头像缩写（agentLabel 首字）
	expect(card.className).toContain("border-hairline");
	expect(screen.getByTestId("delegation-card-avatar").textContent).toBe("探");

	// 场景 B：model/thinking null（跟随主代理）、不附带、带 2 个附件 → 出现 📎 2
	rerender(
		<DelegationCard
			draft={{
				...baseDraft,
				model: null,
				thinking: null,
				attachRounds: 0,
				attachments: [
					{ kind: "file", name: "a.txt", path: "/u/a.txt", size: 1 },
					{ kind: "file", name: "b.txt", path: "/u/b.txt", size: 2 },
				],
			}}
			onEdit={mock()}
			onRemove={mock()}
		/>,
	);
	const card2 = screen.getByTestId("delegation-card");
	expect(card2.textContent).toContain("跟随主代理");
	expect(card2.textContent).toContain("不附带");
	expect(card2.textContent).toContain("📎 2");
});

test("hover 显示 × 与「点击编辑」；点主体触发 onEdit，点 × 触发 onRemove", () => {
	const onEdit = mock();
	const onRemove = mock();
	render(<DelegationCard draft={baseDraft} onEdit={onEdit} onRemove={onRemove} />);
	const card = screen.getByTestId("delegation-card");
	// title「点击编辑」挂在卡片主体上（hover 提示文案）
	expect(card.getAttribute("title")).toBe("点击编辑");
	// × 按钮存在（CSS 控制视觉显隐，DOM 始终可点击），title「删除」
	const removeBtn = screen.getByTestId("delegation-card-remove");
	expect(removeBtn.getAttribute("title")).toBe("删除");
	// 点 × 只触发 onRemove，不冒泡到主体的 onEdit
	fireEvent.click(removeBtn);
	expect(onRemove).toHaveBeenCalledTimes(1);
	expect(onEdit).not.toHaveBeenCalled();
	// 点主体触发 onEdit
	fireEvent.click(card);
	expect(onEdit).toHaveBeenCalledTimes(1);
});
