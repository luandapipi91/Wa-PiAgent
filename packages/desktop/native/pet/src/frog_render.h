// frog_render.h — 合并重构产物（纯机械合并）：原 frog_model.h + hit_test.h + menu_model.h 原样保序拼接，
// 仅去重 include、guard 改名 FROG_RENDER_H；代码与注释逻辑零改动。
#ifndef FROG_RENDER_H
#define FROG_RENDER_H

// ── 原 frog_model.h ──
// frog_model.h — 形状指令表（纯渲染数据层）：pet.html frogSvg(L1075-1128)/fxSvg(L1130-1227)
// 的逐行翻译。颜色/坐标/半径/字号/透明度逐字保留，SVG 元素语法换成 ShapeCmd（pet_types.h）；
// g 变换在生成时烘焙进指令坐标（场景域），渲染器（任务 10 gfx_d2d）零变换。
// 本层不碰 Win32/D2D。

#include <string>
#include <vector>

#include "src/pet_core.h"  // 原 pet_state.h（合并后随 rand_util.h 同居 pet_core.h）
#include "src/pet_types.h"

namespace pet {

// 文本测量接口：对话气泡文本宽度（pet.html textWidth L1068-1072，bold 微软雅黑，返回宽 DIP）。
// 任务 6 测试注入固定实现；任务 10 由 DWrite 提供真实现。
struct IMeasure {
  virtual ~IMeasure() = default;
  virtual double measureText(const std::string& text, double fontSizePx) = 0;
};

// 一帧渲染指令（账本裁决 #3）。extraRects 供菜单层（任务 8）注入命中矩形，
// buildFrame 输出恒为空；任务 7 hitAny 消费。
struct Frame {
  std::vector<ShapeCmd> cmds;
  std::vector<Rect> extraRects;
};

// frogSvg + fxSvg 的逐行翻译。绘制顺序与基准一致：frog（影子→身体→眼→嘴→腮红→腿脚）
// → fx（舌头→苍蝇[本版不做，留注释位]→吹泡泡→鼾泡→对话气泡→音符→爱心→水珠→晕星星）。
Frame buildFrame(const PetState& st, IMeasure& measure);

} // namespace pet

// ── 原 hit_test.h ──
// hit_test.h — 命中几何（纯几何判定，不碰 Win32）：鼠标点是否落在帧内任一形状上。
// 任务 7：hitAny 消费 frog_model 的 Frame（椭圆精确判定含 rotateDeg、QuadPath 包围盒、
// Text 测量宽×fontSize 高、RoundRect 气泡本体）+ 菜单矩形 frame.extraRects 优先（任务 8 注入）。
// 调用方（任务 11 窗口层）负责屏幕→场景坐标换算后传入 ptInScene。


namespace pet {

// 场景域命中判定。measure 供 Text 宽度测量（注入 IMeasure；为 nullptr 时跳过 Text——
// 文本均为气泡内文字（气泡本体 RoundRect 已覆盖）与装饰音符/爱心，命中价值低）。
// 边界 ±1e-9 容差内视为命中：宁可收鼠标不可穿走（穿透卡死比误收更伤用户）。
bool hitAny(const Frame& frame, const Vec2& ptInScene, IMeasure* measure = nullptr);

} // namespace pet

// ── 原 menu_model.h ──
// menu_model.h — 右键菜单纯逻辑层（不碰 Win32/D2D）。
// 基准：pet.html L103-130（结构/项序/文案逐字）+ L1309-1456（行为逐行）+ L58-96（CSS 视觉常量）。
// - clamp「归属屏 ∩ 窗口」双约束（screenRectInWindow L1341-1352 + menuRoom/placeMenu L1357-1371）
// - 子菜单布局（L1392-1413 layoutSubMenu：右/左翻转 + 垂直上移 + maxHeight 滚动）
// - 光标离开 30 帧（kMenuAwayTicks，≈1.2s@40ms）收起、回入清零（checkMenuDismiss L1325-1331）
// - 缩放滑条映射 pct = 50 + (x-trackL)/(trackR-trackL)*150，clamp [50,200]（sizeRange L1434-1439）
// 动作 id 与 pet.html data-act 逐字，app 层（任务 10/11）直传 runAction（pet_state.h）。
// isOpen() 供 app 层喂 TickInput.menuOpen（L739-740 菜单展开期抑制自发调度）。
// 坐标域：菜单几何为窗口内 DIP（menuRoot.style.left/top 同域）；layout 入参为屏幕域，内部
// 按「home 屏 − 窗口位置」换算（基准 realWinX 优先的语义由 app 层保证：传入的 win 是实际窗口位置）。

#include <cstdint>


namespace pet {

// ─── 视觉常量（.gmenu/.mi/.sep/.sub/.sizerow CSS L58-96 逐字；渲染任务 10 消费）───
namespace menu_css {
constexpr double kBorder = 2.0;                          // border: 2px solid #4a7a3a
constexpr double kRadius = 10.0;                         // .gmenu/.sub border-radius: 10px
constexpr double kItemRadius = 6.0;                      // .mi border-radius: 6px
constexpr double kMenuPadV = 5.0, kMenuPadH = 4.0;       // .gmenu/.sub padding: 5px 4px
constexpr double kMenuMinW = 150.0;                      // .gmenu min-width: 150px
constexpr double kFontPx = 12.0;                         // .mi font-size: 12px
constexpr double kItemPadL = 14.0, kItemPadR = 26.0;     // .mi padding: 6px 26px 6px 14px
constexpr double kItemPadTB = 6.0;
constexpr double kItemMarginV = 2.0, kItemMarginH = 4.0; // .mi margin: 2px 4px
constexpr double kLineH = kFontPx * 1.2;                 // .mi 行高：未设 line-height →
                                                         //   浏览器 normal 的确定性近似（渲染文本锚点中心同用）
constexpr double kSepH = 1.0;                            // .sep height: 1px
constexpr double kSepMarginV = 4.0, kSepMarginH = 10.0;  // .sep margin: 4px 10px
// .sizerow：padding 4px 10px 6px 8px、margin 2px 4px、gap 6px；轨道 120×5、拇指 14×14
constexpr double kSizePadT = 4.0, kSizePadR = 10.0, kSizePadB = 6.0, kSizePadL = 8.0;
constexpr double kSizeGap = 6.0;
constexpr double kTrackW = 120.0, kTrackH = 5.0, kThumbD = 14.0;
constexpr double kLabFont = 11.0;                        // .lab（🐸）font-size: 11px
constexpr double kLabBigFont = 14.0;                     // .lab.big（🐸🐸🐸）font-size: 14px
constexpr double kPctFont = 12.0;                        // .pct font-size: 12px（bold）
constexpr double kPctMinW = 34.0;                        // .pct min-width: 34px
// 颜色（0xAARRGGBB）
constexpr uint32_t kBg = 0xFFFFFFFFu;        // .gmenu/.sub background: #ffffff
constexpr uint32_t kBorderCol = 0xFF4A7A3Au; // border #4a7a3a
constexpr uint32_t kTextCol = 0xFF2F4A2Au;   // .mi color #2f4a2a
constexpr uint32_t kHoverBg = 0xFFD8F3C1u;   // .mi:hover/.open background #d8f3c1
constexpr uint32_t kHoverText = 0xFF245C2Au; // .mi:hover/.open color #245c2a
constexpr uint32_t kActiveBg = 0xFFB9E39Bu;  // .mi:active background #b9e39b
constexpr uint32_t kSepCol = 0xFFDCEAD0u;    // .sep background #dcead0
constexpr uint32_t kThumbCol = 0xFF4A7A3Au;  // slider-thumb background #4a7a3a
constexpr uint32_t kTrackFillCol = 0xFFA8D38Bu; // 轨道已填充段 #a8d38b
constexpr uint32_t kTrackRestCol = 0xFFDCEAD0u; // 轨道余段 #dcead0
} // namespace menu_css

// ─── 菜单条目（结构层）───
enum class MenuEntryKind { Item, Sep, SizeRow };
struct MenuEntry {
  MenuEntryKind kind = MenuEntryKind::Item;
  const char* label = "";  // Item：文案逐字（L104-130；溜达项随勾选态「溜达：开/关」L539）
  const char* act = "";    // Item：data-act 逐字；主菜单两项为保留 id（interact/close，
                           //   基准中分别是 hover listener 与 miClose listener，app 层分流）
};

// ─── 命中结果 ───
struct MenuHitResult {
  enum class Kind { None, Interact, Close, Act, SizeRow };
  Kind kind = Kind::None;
  const char* act = "";  // Kind::Act 时为 data-act（app 层照基准 L1447-1455：
                         //   "wander"→toggleWander，其余→ensureAwake + runAction + hideMenus）
};

// ─── 菜单模型 ───
class MenuModel {
public:
  // 文本宽度测量（对话气泡同款接口，frog_model.h IMeasure）。nullptr 时文本宽按 0 计、
  // 由 min-width 150 兜底（对应基准 offsetWidth||168 的兜底精神）。
  explicit MenuModel(IMeasure* measure = nullptr);

  // ── 开合 ──
  // showMainMenu/placeMenu（L1357-1371）：clickPt 为屏幕域右键点击点；home=归属屏、win=窗口
  //（均屏幕域）。换算窗口域后 clamp 到「归属屏 ∩ 窗口」双约束（menuRoom 逐字：4px 边距 +
  // max(minL,…) 兜底）。打开主菜单、收起子菜单（对应 pointerdown 先 hideMenus L1237）。
  void layout(const Vec2& clickPt, const Rect& home, const Rect& win);
  void hide();              // hideMenus（L1314-1320）：全收 + away 清零
  bool isOpen() const;      // menuWinOpen → TickInput.menuOpen
  bool isSubOpen() const;   // menuInter 显示中
  void openSub();           // miInter mouseenter（L1377-1381）：展开并 layoutSubMenu(主菜单 top)

  // ── 离开收起（checkMenuDismiss L1325-1331 逐字）──
  // cursorInMenu=false 累计，达 kMenuAwayTicks(30) 收起；true 清零。未打开时恒清零（L1326）。
  // 基准 L1327「光标未知（hostGp null）不累计」分支：由 app 层不调用本函数表达。
  void tick(bool cursorInMenu);

  // ── 命中（pt 窗口域）──
  // 子菜单展开且 pt 在子菜单内 → 子菜单条目优先；否则主菜单条目；否则 None。
  MenuHitResult hit(const Vec2& pt) const;

  // ── 缩放滑条（sizeRange input L1434-1439 + applyScale L1424-1437 的 K clamp [0.5,2.0]）───
  double sliderPct(double trackX) const;  // 轨道 x → 50..200（clamp）
  double sliderX(double pct) const;       // pct → 轨道起点相对偏移（调用方 + trackRect().l 得绝对 x；与 sliderPct 互逆，往返误差 <0.5）
  double sliderPct() const;               // 当前值（setFromConfig 或拖动写入）
  void setSliderPct(double pct);          // 拖动写入（clamp [50,200]；applyScale 由 app 层调）

  // ── 配置对接 ──
  void setFromConfig(const PetConfig& c); // scale→滑条值（×100 clamp）、wander→勾选态文案
  void setToConfig(PetConfig& c) const;   // 滑条值→scale（/100）
  void setWander(bool on);                // toggleWander 后同步文案（L539）
  const char* wanderLabel() const;        // 「溜达：开/关」逐字

  // ── 几何（窗口域 border-box；渲染任务 10 与 hit 消费）───
  Rect mainRect() const;            // 主菜单整体
  Rect subRect() const;             // 子菜单整体（未展开时全 0）
  double subMaxHeight() const;      // 子菜单内容 maxHeight（滚动，L1411-1412）
  int mainCount() const;
  int subCount() const;
  MenuEntry mainEntry(int i) const;
  MenuEntry subEntry(int i) const;
  Rect mainEntryRect(int i) const;  // 第 i 条目含 margin 的命中/绘制区（x 全宽）
  Rect subEntryRect(int i) const;
  Rect trackRect() const;           // 滑条轨道（sliderPct/sliderX 的 trackL/trackR 即其 l/r）

private:
  void rebuildGeom();               // 重算主/子菜单 w/h（文本宽度变化后调用）
  void layoutSub(double top);       // L1392-1413 逐字
  Rect screenRectInWin() const { return {home_.l - win_.l, home_.r - win_.l, home_.t - win_.t, home_.b - win_.t}; }  // {l,r,t,b}
  double textW(const char* s, double fontPx) const;

  IMeasure* m_ = nullptr;
  Rect home_{}, win_{};             // layout 入参缓存（layoutSubMenu 的 sr 复用）
  bool open_ = false, subOpen_ = false;
  int away_ = 0;
  double pct_ = 100.0;              // 滑条当前值（基准 value=100）
  bool wander_ = true;              // 溜达勾选态（L539）
  Rect main_{}, sub_{};             // border-box（窗口域）
  double mainW_ = 0, mainH_ = 0, subW_ = 0, subH_ = 0;
  double subMaxH_ = 0;
  double pctTextW_ = 0;             // 「NNN%」宽度（值变化影响子菜单宽，缓存参与 rebuild）
};

} // namespace pet

#endif // FROG_RENDER_H
