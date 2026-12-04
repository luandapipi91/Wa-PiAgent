import { useEffect, useRef } from "react";
import type { CSSProperties } from "react";
import type { SkillSource } from "@wa-pi/shared";
import { useTranslation } from "../../i18n/useTranslation";
import { skillKeyOf } from "../../store/skills";
import { AgentMenuItem } from "./AgentMenuItem";

export interface MenuItem {
    id: string;
    name: string;
    description?: string;
    path?: string;
    source?: SkillSource;
    isDir?: boolean;
    avatar?: string;
    avatarColor?: string;
    disabled?: boolean;
}

interface Props {
    type: "agent" | "file" | "skill" | "command";
    items: MenuItem[];
    highlightedIndex: number;
    onSelect: (item: MenuItem) => void;
    onHover: (index: number) => void;
    emptyText?: string;
    /** 定位类覆写：默认为聊天输入框上方居中弹层；其他宿主（如自动化任务弹窗的 fixed 容器）可覆写 */
    positionClassName?: string;
    /** 定位样式覆写：与 positionClassName 搭配使用（如锚定入口的运行时坐标 bottom/left）；不传不影响布局 */
    positionStyle?: CSSProperties;
    /** 描述换行显示（最多两行 line-clamp-2）：弹窗等窄容器宿主开启；默认单行截断（truncate），主输入框行为不变 */
    wrapDescription?: boolean;
}

export function QuickInvokeMenu({
    type,
    items,
    highlightedIndex,
    onSelect,
    onHover,
    emptyText,
    positionClassName,
    positionStyle,
    wrapDescription,
}: Props) {
    const highlightedElRef = useRef<HTMLElement | null>(null);
    const { t } = useTranslation();
    /** 列表 key：同名技能可能来自不同来源（项目同名遮蔽内置），需带来源维度避免重复 key */
    const itemKey = (item: MenuItem): string => skillKeyOf(item.source, item.id);
    /** 来源标签文本 */
    const sourceLabel = (source?: SkillSource): string | null => {
        if (!source) return null;
        switch (source.type) {
            case "builtin":
                return t("ui.quickInvokeMenu.sourceBuiltin");
            case "project":
                return source.projectName
                    ? t("ui.quickInvokeMenu.sourceProjectName", { name: source.projectName })
                    : t("ui.quickInvokeMenu.sourceProject");
            case "extension":
                return source.name ?? t("ui.quickInvokeMenu.sourceExtension");
            default:
                return null;
        }
    };

    // 键盘上下导航时，让高亮项自动滚动到可视区域内
    useEffect(() => {
        highlightedElRef.current?.scrollIntoView?.({ block: "nearest" });
    }, [highlightedIndex]);

    return (
        <div
            data-testid="quick-invoke-menu"
            style={positionStyle}
            className={
                positionClassName ??
                "absolute bottom-full left-1/2 -translate-x-1/2 mb-2 w-[560px] max-w-[calc(100vw-2rem)]" +
                    " max-h-[320px] overflow-y-auto bg-surface border border-hairline rounded-xl shadow-xl z-50 p-1.5"
            }
        >
            {items.length === 0 ? (
                <div className="px-4 py-3 text-sm text-tertiary text-center">
                    {emptyText ?? t("ui.quickInvokeMenu.emptyDefault")}
                </div>
            ) : type === "agent" ? (
                // @ 智能体：复用 AgentMenuItem，与 AgentDropdown 视觉完全一致
                <div className="flex flex-col gap-0.5">
                    {items.map((item, i) => (
                        <AgentMenuItem
                            key={itemKey(item)}
                            name={item.name}
                            description={item.description}
                            avatar={item.avatar}
                            avatarColor={item.avatarColor}
                            highlighted={i === highlightedIndex}
                            onClick={
                                item.disabled ? undefined : () => onSelect(item)
                            }
                            onMouseEnter={() => onHover(i)}
                            innerRef={
                                i === highlightedIndex
                                    ? (el) => {
                                          highlightedElRef.current = el;
                                      }
                                    : undefined
                            }
                            testId={`quick-invoke-item-${i}`}
                        />
                    ))}
                </div>
            ) : (
                <ul className="flex flex-col gap-0.5">
                    {items.map((item, i) => (
                        <li
                            key={itemKey(item)}
                            ref={
                                i === highlightedIndex
                                    ? (highlightedElRef as any)
                                    : undefined
                            }
                            data-testid={`quick-invoke-item-${i}`}
                            className={`flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-sm transition-colors ${
                                item.disabled
                                    ? "opacity-40 cursor-not-allowed"
                                    : "cursor-pointer"
                            } ${
                                i === highlightedIndex && !item.disabled
                                    ? "bg-accent-soft"
                                    : item.disabled
                                      ? ""
                                      : "hover:bg-surface-hover"
                            }`}
                            onClick={
                                item.disabled ? undefined : () => onSelect(item)
                            }
                            onMouseEnter={() => onHover(i)}
                        >
                            {type === "file" ? (
                                <>
                                    <span className="w-7 h-7 rounded-md bg-surface-hover flex items-center justify-center text-sm flex-shrink-0">
                                        {item.isDir ? "📁" : "📄"}
                                    </span>
                                    <div className="flex flex-col min-w-0">
                                        <span className="text-primary truncate">
                                            {item.name}
                                        </span>
                                        {item.path && (
                                            <span className="text-xs text-tertiary truncate">
                                                {item.path}
                                            </span>
                                        )}
                                    </div>
                                </>
                            ) : (
                                <>
                                    <span className="w-7 h-7 rounded-md bg-surface-hover flex items-center justify-center text-sm flex-shrink-0">
                                        ⚡
                                    </span>
                                    <div className="flex flex-col min-w-0 flex-1">
                                        <span className="text-primary truncate">
                                            {item.name}
                                        </span>
                                        {item.description && (
                                            <span
                                                className={`text-xs text-tertiary ${
                                                    wrapDescription
                                                        ? "line-clamp-2"
                                                        : "truncate"
                                                }`}
                                            >
                                                {item.description}
                                            </span>
                                        )}
                                    </div>
                                    {sourceLabel(item.source) && (
                                        <span className="text-[calc(11px*var(--font-scale))] leading-4 text-tertiary px-1.5 py-0.5 border border-hairline rounded-md flex-shrink-0">
                                            {sourceLabel(item.source)}
                                        </span>
                                    )}
                                </>
                            )}
                        </li>
                    ))}
                </ul>
            )}
        </div>
    );
}
