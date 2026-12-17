// app_platform.cpp — 合并重构产物（纯机械合并）：exe 编排层单一编译单元。
// 原 app.h + app.cpp + window_win32.h/.cpp + gfx_d2d.h/.cpp + main.cpp 原样保序拼接；
// 仅平台头/标准头统一顶部、原 .h 内容作为内部声明并入（guard/#pragma once 去除）；
// 匿名 namespace 符号冲突处理：gfx_d2d 段 utf8ToWide → utf8ToWide_gfx；代码与注释逻辑零改动。
//（注：映射表中的 dpi_util.h 段并入 pet_core.h，test_dpi_util 断言依赖其纯函数，见合并报告。）

// ═══ 统一 include 区（原各段 include 合并去重，平台头置顶）═══

#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <windowsx.h>
#include <shellapi.h>
#include <objbase.h>
#include <d2d1.h>
#include <dcomp.h>
#include <d3d11.h>
#include <dwrite.h>
#include <dxgi1_2.h>

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <cwchar>
#include <list>
#include <map>
#include <memory>
#include <optional>
#include <string>
#include <utility>
#include <vector>

#include "src/pet_types.h"
#include "src/pet_core.h"
#include "src/frog_render.h"
#include "src/infra.h"

// ── 原 window_win32.h（内部声明）──
// window_win32.h — Win32 窗口宿主：建窗/DPI 屏表/穿透/指针捕获/事件队列/waitable timer。
// 设计 §5：WS_POPUP + WS_EX_NOREDIRECTIONBITMAP|WS_EX_TOPMOST|WS_EX_TOOLWINDOW；
// 穿透 = WS_EX_LAYERED|WS_EX_TRANSPARENT 动态双切（仅状态变化时 SetWindowLongPtr，
// 复用基准 checkClickThrough L364-384 策略）；PerMonitorV2 感知。
// 坐标域：内部全程 DIP（复刻 Electron CSS 域），物理像素只在 OS 边界换算（dpi_util）。
//（原 #pragma once / WIN32_LEAN_AND_MEAN / windows.h / dpi_util.h include 区已统一至文件顶部；
//  dpi_util.h 段现位于 pet_core.h，测试目标同源）
namespace pet {

// 窗口过程 → app 主循环的输入事件（基准 pointerdown/up/contextmenu/pointercancel 对应物）
struct WinEvent {
  enum class Kind { LDown, LUp, RMenu, CaptureLost, Esc };
  Kind kind = Kind::LDown;
  Vec2 ptScreen{};   // 事件点（屏幕 DIP 域；LDown=屏幕坐标、RMenu=右键释放点、Esc/LUp 不用）
};

class WindowWin32 {
public:
  ~WindowWin32();

  // PerMonitorV2 感知 + 注册类 + 建窗（物理尺寸由 DIP×主屏 DPI 换算）
  bool create(HINSTANCE hInst);

  // ── 屏表（DIP 域）与 DPI ──
  void refreshScreens();                    // EnumDisplayMonitors → DIP 屏表 + virt 并集
  const std::vector<ScreenDpi>& screens() const { return screens_; }
  const Rect& virtRect() const { return virt_; }
  std::uint32_t dpiAt(const Vec2& ptScreenDip) const { return dpiForPoint(screens_, ptScreenDip); }
  // 窗口当前所在屏的 DPI（SetWindowPos/GetCursorPos 边界换算用它）
  std::uint32_t windowDpi() const;

  // ── 光标/窗口几何 ──
  Vec2 cursorScreenDip() const;              // GetCursorPos → 所在屏 DPI → DIP 屏幕域
  void setWindowPosDip(double x, double y);  // DIP 屏幕域 → 物理 SetWindowPos（仅位置，同值去重由 app 层管）
  void setWindowSizeDip(double w, double h); // 尺寸（建窗后/DPI 变化时）
  Vec2 windowPosScreenDip() const;           // 实际窗口位置（穿透判定的 realWinX 口径，基准 L376-378）
  Vec2 clientSizeDip() const;                // 客户区尺寸（DIP）

  // ── 穿透（基准 checkClickThrough 策略的 Win32 端）──
  void setClickThrough(bool on);             // WS_EX_LAYERED|WS_EX_TRANSPARENT 增删（仅变化时生效）
  bool clickThrough() const { return clickThrough_; }

  // ── 指针捕获（拖动；基准 setPointerCapture 对应物）──
  void setCapture(bool on);                  // on=SetCapture / off=ReleaseCapture

  // ── 事件队列 ──
  std::vector<WinEvent> drainEvents();       // 主循环每帧取空

  // ── waitable timer（40ms 逻辑 tick）──
  bool createTimer();
  // 等待下次 tick（ms）；期间分发到来的窗口消息。返回 true=逻辑 tick 到期，false=异常
  bool waitTick(std::uint32_t ms);

  HWND hwnd() const { return hwnd_; }
  HINSTANCE hinst() const { return hinst_; }

private:
  static LRESULT CALLBACK wndProc(HWND, UINT, WPARAM, LPARAM);
  void onMessage(UINT msg, WPARAM wp, LPARAM lp);

  HWND hwnd_ = nullptr;
  HINSTANCE hinst_ = nullptr;
  HANDLE timer_ = nullptr;
  bool clickThrough_ = false;
  std::uint32_t windowDpiCache_ = 96;
  std::vector<ScreenDpi> screens_;
  Rect virt_{};
  std::vector<WinEvent> events_;
  wchar_t className_[64] = L"GuaguaPetWnd";
};

} // namespace pet

// ── 原 gfx_d2d.h（内部声明）──
// gfx_d2d.h — Direct2D 渲染宿主：D3D11→DXGI 合成交换链→D2D→DirectComposition 全链路。
// 职责：把 Frame（窗口域 DIP 指令表）画到 per-pixel-alpha 合成交换链；
// measureText 实现 IMeasure（DWrite TextLayout 测宽，替代离屏 canvas）。
// 坐标边界：cmd 坐标为窗口域 DIP，render 时 ×dpi/96 → 物理像素（设计 §5 像素域）。
// 工程记录（重要，供审查/回溯）：
//   ① 早期冒烟「黑屏」的共同根因是窗口从未 ShowWindow——隐藏窗口无任何合成输出，
//     DComp 与 ULW 两路线皆然；修复 ShowWindow 后 DComp 路线验证可见。
//   ② flip 模型与 D2D1.0 CreateDxgiSurfaceRenderTarget 不兼容（RT 绑定死 buffer 0，
//     Present 轮转后内容画在不显示的缓冲上）→ 离屏纹理 + 每帧 CopyResource 中转。
//   ③ MinGW 头缺 ID2D1Device1 → 用 D2D1.0 经典 interop 接口（绘制能力等价）。
//（原 include 区（windows.h / frog_model.h 即现 frog_render.h）已统一至文件顶部）
namespace pet {

class GfxD2D final : public IMeasure {
public:
  ~GfxD2D() override;

  bool init(HWND hwnd, std::uint32_t physW, std::uint32_t physH);
  bool resize(std::uint32_t physW, std::uint32_t physH);   // 换屏 DPI 变化时重建

  void render(const Frame& frame, double dpiScale);        // DIP(窗口域)×dpiScale→物理

  double measureText(const std::string& text, double fontSizePx) override;  // IMeasure

private:
  struct Impl;
  Impl* impl_ = nullptr;
  bool inited_ = false;
};

} // namespace pet

// ── 原 app.h（内部声明）──
// app.h — exe 编排层：Win32 窗口 + D2D 渲染 + 状态机 + 管道 + 菜单 + 配置节流落盘。
// 主循环（40ms waitable timer）：窗口事件 → 输入采集（光标/拖动/屏幕/DPI）→ tickCore →
// buildFrame（窗口域统一 + 菜单指令追加）→ hitAny → 穿透切换 → render（脏标记 + sleep 降频）。
//（原 include 区（config/frog_model/gfx_d2d/hit_test/menu_model/pet_state/pipe_client/window_win32）
//  已由文件顶部统一 include（pet_types/pet_core/frog_render/infra）+ 本文件内联声明替代）
namespace pet {

class App {
public:
  struct Options {
    HINSTANCE hinst = nullptr;
    std::wstring pipeName;    // --pipe <名>（缺省 = 开发预览降级模式）
    std::wstring configPath;  // --config <路径>（缺省 = %TEMP%\guagua_config.json，开发兜底）
  };

  int run(const Options& opt);

private:
  // 帧内子步骤（run 主循环逐帧调用）
  void handleWinEvents();            // 窗口事件 → 拖动/菜单/点击事件聚合
  void collectInput(TickInput& in);  // 光标/速度/菜单态/双域 rect 喂数
  void applyPos();                   // winPosFor(fx,fy) → SetWindowPos（变化才调，基准 applyPos L1040）
  void buildScene(Frame& f, const Vec2& ptWin);    // buildFrame + 蛙指令平移 OFF + 菜单追加
  void buildMenuCmds(Frame& f, const Vec2& ptWin); // 菜单几何 → ShapeCmd（复用 menu_css）
  void updateClickThrough(const Frame& f, const Vec2& cursor, const Vec2& realWin);
  void pumpPipe();                   // 管道消息：celebrate/shutdown/hello/断线自杀
  void saveConfigThrottled();        // 1s 节流落盘 + savePosIfMoved（基准 L229-235）
  void maintainScreens();            // 屏表刷新节流 + 换屏 DPI 变化时重设窗口/渲染目标
  PetConfig currentCfg() const;      // 状态 → PetConfig（基准 saveConfig L205-217 字段口径）
  void exitGracefully();             // 落盘 + 发 closed + ExitProcess(0)（shutdown/断线/菜单关闭共用，审查重点 2）
  void runMenuAction(const MenuHitResult& hit);  // 菜单动作分发（基准 L1447-1455 + miClose/miInter）
  void applyScale(double pct);       // 基准 applyScale L1424-1437（K clamp + fx/fy clamp 归属屏）
  void checkHoverOpenSub(const Vec2& ptWin);     // 光标悬停「互动 ▸」→ openSub（基准 mouseenter）

  WindowWin32 win_;
  GfxD2D gfx_;
  std::unique_ptr<MenuModel> menu_;  // gfx 初始化后构造（文本测量依赖 DWrite）
  PipeClient pipe_;
  bool pipeOn_ = false;

  PetState st_;
  Mt19937Rng rng_{0xC0FFEEu};

  // 窗口位置（期望值，屏幕 DIP 域 = 基准 winX/winY）与速度采样基准
  double winX_ = 60, winY_ = 80;
  std::optional<double> lastWx_;

  // 穿透/捕获/点击聚合
  bool grabbing_ = false;            // SetCapture 中（强制非穿透，基准 L371-374）
  bool pendingBelly_ = false;        // LDown 成 grab → LUp 未 moved → LeftBelly（任务 3 约定）
  bool downStartled_ = false;        // LDown 睡眠吓醒路径已置 LeftBelly → LUp 不再置（防重复，终审 I-1）
  bool sliderDragging_ = false;      // 滑条拖动中（SizeRow 按下后连续调 pct）
  ClickKind clickFrame_ = ClickKind::None;  // 本帧聚合点击（LUp 未 moved → LeftBelly）
  std::optional<MenuHitResult> menuDownHit_;  // 菜单按下时命中（click = down/up 同条目判定）

  // 配置节流落盘（1s）与 savePosIfMoved 周期
  std::wstring configPath_;
  bool cfgDirty_ = false;
  std::uint64_t lastSaveMs_ = 0;
  bool saveTouched_ = false;         // 是否落过盘（lastSaveMs 有效性）
  Vec2 lastSavedPos_{0, 0};
  int posCheckTick_ = 0;

  // 渲染脏标记 + sleep 降频
  Frame lastFrame_;
  bool hasLastFrame_ = false;
  int frameIdx_ = 0;
  std::uint32_t curDpi_ = 96;        // 窗口所在屏 DPI（变化 → 重设窗口尺寸 + gfx resize）
  std::uint64_t screensCheckMs_ = 0; // 屏表刷新节流

  bool quit_ = false;                // 降级模式 Esc / 消息循环退出
};

} // namespace pet

// ── 原 app.cpp ──
// app.cpp — exe 编排层实现。行为基准 = pet.html：
//   拖动/穿透/菜单接线 L1255-1505、checkClickThrough L364-384、boot L1477-1515、
//   applyPos L1040、applyScale L1424-1437、saveConfig/savePosIfMoved L204-235。
// 坐标域统一：Frame 指令与命中全部在窗口域 DIP（蛙指令生成后平移场景偏移 OFF）；
// 屏幕 DIP 域只在 Win32 边界与物理像素互转（dpi_util）。
//（原 include 区（app.h / <cstdio> <cstring> <objbase.h>）已统一至文件顶部）
namespace pet {
namespace {

inline bool inRect(const Rect& r, const Vec2& p) {
  return p.x >= r.l && p.x <= r.r && p.y >= r.t && p.y <= r.b;
}

inline std::wstring utf8ToWide(const std::string& s) {
  if (s.empty()) return {};
  int n = MultiByteToWideChar(CP_UTF8, 0, s.c_str(), static_cast<int>(s.size()), nullptr, 0);
  std::wstring w;
  if (n <= 0) return w;
  w.resize(static_cast<std::size_t>(n));
  MultiByteToWideChar(CP_UTF8, 0, s.c_str(), static_cast<int>(s.size()), w.data(), n);
  return w;
}

std::wstring devDefaultConfigPath() {
  wchar_t buf[MAX_PATH]{};
  DWORD n = GetTempPathW(MAX_PATH, buf);
  return n ? (std::wstring(buf) + L"guagua_config.json") : L"guagua_config.json";
}

// Frame 脏标记：指令表逐项全等（全等才允许跳过 Present，设计 §5）
bool sameCmd(const ShapeCmd& a, const ShapeCmd& b) {
  if (a.kind != b.kind) return false;
  switch (a.kind) {
    case ShapeCmd::Kind::Ellipse:
      return a.cx == b.cx && a.cy == b.cy && a.rx == b.rx && a.ry == b.ry &&
             a.rotateDeg == b.rotateDeg;
    case ShapeCmd::Kind::QuadPath: {
      if (a.quads.size() != b.quads.size()) return false;
      for (std::size_t i = 0; i < a.quads.size(); ++i)
        for (int k = 0; k < 4; ++k)
          if (a.quads[i][k] != b.quads[i][k]) return false;
      return true;
    }
    case ShapeCmd::Kind::Line:
      return a.x1 == b.x1 && a.y1 == b.y1 && a.x2 == b.x2 && a.y2 == b.y2;
    case ShapeCmd::Kind::RoundRect:
      return a.x == b.x && a.y == b.y && a.w == b.w && a.h == b.h && a.rx2 == b.rx2 && a.ry2 == b.ry2;
    case ShapeCmd::Kind::Text:
      return a.text == b.text && a.cx == b.cx && a.cy == b.cy && a.fontSize == b.fontSize;
  }
  return false;
}

bool sameFrame(const Frame& a, const Frame& b) {
  if (a.cmds.size() != b.cmds.size() || a.extraRects.size() != b.extraRects.size()) return false;
  for (std::size_t i = 0; i < a.cmds.size(); ++i) {
    const ShapeCmd& x = a.cmds[i];
    const ShapeCmd& y = b.cmds[i];
    if (!sameCmd(x, y)) return false;
    if (x.strokeW != y.strokeW || x.opacity != y.opacity || x.fill != y.fill ||
        x.stroke != y.stroke || x.fillArgb != y.fillArgb || x.strokeArgb != y.strokeArgb ||
        x.boldText != y.boldText)
      return false;
  }
  for (std::size_t i = 0; i < a.extraRects.size(); ++i) {
    const Rect& x = a.extraRects[i];
    const Rect& y = b.extraRects[i];
    if (x.l != y.l || x.r != y.r || x.t != y.t || x.b != y.b) return false;
  }
  return true;
}

// 菜单条目文字基线近似（normal line-height 的基线位置：kLineH=1.2em 近似下基线 ≈0.95em）
constexpr double kTextBaselineNudge = 0.95;

ShapeCmd mkRect(double x, double y, double w, double h, double rad, std::uint32_t fill,
                std::uint32_t stroke, float strokeW) {
  ShapeCmd c;
  c.kind = ShapeCmd::Kind::RoundRect;
  c.x = x; c.y = y; c.w = w; c.h = h; c.rx2 = rad; c.ry2 = rad;
  if (fill != 0) { c.fill = true; c.fillArgb = fill; }
  if (stroke != 0) { c.stroke = true; c.strokeArgb = stroke; c.strokeW = strokeW; }
  return c;
}

ShapeCmd mkText(const char* s, double cx, double baselineY, double fontPx, std::uint32_t col,
                bool bold) {
  ShapeCmd c;
  c.kind = ShapeCmd::Kind::Text;
  c.text = s; c.cx = cx; c.cy = baselineY; c.fontSize = fontPx;
  c.fill = true; c.fillArgb = col; c.boldText = bold;
  return c;
}

} // namespace

int App::run(const Options& opt) {
  // WIC（渲染位图）需要 COM 初始化；STA 单线程与全部 D2D/DWrite/DComp 调用同线程
  CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
  configPath_ = opt.configPath.empty() ? devDefaultConfigPath() : opt.configPath;

  if (!win_.create(opt.hinst)) return 1;
  curDpi_ = win_.windowDpi();
  win_.setWindowSizeDip(static_cast<double>(kWinMaxW), static_cast<double>(kWinMaxH));
  if (!gfx_.init(win_.hwnd(),
                 static_cast<std::uint32_t>(dipToPhys(kWinMaxW, curDpi_)),
                 static_cast<std::uint32_t>(dipToPhys(kWinMaxH, curDpi_))))
    return 1;
  menu_ = std::make_unique<MenuModel>(&gfx_);
  if (!win_.createTimer()) return 1;

  // 管道（--pipe 存在 = 宿主 spawn 模式）：connect → 发 ready（设计 §5）
  if (!opt.pipeName.empty()) {
    const std::wstring& pn = opt.pipeName;
    std::string narrow(pn.begin(), pn.end());  // 管道名为 ASCII（\\.\pipe\guagua-…）
    pipeOn_ = pipe_.connect(narrow.c_str());
    if (pipeOn_) pipe_.sendLine(encodeReady());
  }

  // 启动段（基准 boot L1477-1515）
  initState(st_, rng_);
  PetConfig cfg = loadConfig(configPath_);
  st_.wander = cfg.wander;
  st_.k = cfg.scale;  // loadConfig 已 clamp [0.5,2.0]
  menu_->setFromConfig(cfg);
  win_.refreshScreens();
  const Rect virt = win_.virtRect();
  {
    const double K = st_.k;
    // anchor（基准 L1484-1487）：minFy=virt.t+round(AY-54K)=round(129K)，maxFy=virt.b-round(54K)
    const double minFy = virt.t + jsRound(129.0 * K);
    const double maxFy = virt.b - jsRound(kFrogCenterDy * K);
    // cfg.pos 有效（loadConfig 失败回默认 {0,0}；合法保存位恒 ≥margin=12，{0,0} 不可能合法出现）
    if (cfg.pos.x != 0.0 || cfg.pos.y != 0.0) {
      st_.fx = clamp(cfg.pos.x, virt.l + kPetEdgeMargin, virt.r - kPetEdgeMargin);
      st_.fy = clamp(cfg.pos.y, minFy, maxFy);
    } else {
      // 虚拟桌面右下角（基准 L1492-1496：直接用 virt.r/virt.b）
      st_.fx = virt.r - 230.0;
      st_.fy = virt.b - 60.0 - kFrogCenterDy * K;
    }
  }
  applyPos();  // 初始落位（winPosFor L1499-1501）
  lastSavedPos_ = {jsRound(st_.fx), jsRound(st_.fy)};

  // ── 主循环：40ms waitable timer ──
  while (!quit_) {
    handleWinEvents();

    TickInput in;
    collectInput(in);
    Vec2 cur = win_.cursorScreenDip();

    // 拖动推进（基准 pointermove L1249-1270 的轮询化：40ms tick 采样 GetCursorPos）
    if (st_.grab.has_value()) updateDrag(st_, cur, winX_, winY_, in.virtRect);
    applyPos();
    // 窗口水平速度（基准 L679-680：vx = winX - last_wx，app 层采样）
    in.winXVelocity = lastWx_ ? (winX_ - *lastWx_) : 0.0;
    lastWx_ = winX_;
    in.click = clickFrame_;
    tickCore(st_, in, rng_);
    clickFrame_ = ClickKind::None;
    applyPos();  // hop/land 等位移（基准 applyPos 每帧）

    // 出参信号 → app 动作
    if (st_.requestSaveConfig) {
      st_.requestSaveConfig = false;
      cfgDirty_ = true;
    }
    if (st_.requestShowMain) {
      st_.requestShowMain = false;
      if (pipeOn_) pipe_.sendLine(encodeShowMain());  // 左键点一下唤回主窗（L1302 host.showMain）
    }

    // 菜单：离开收起 + hover 展开子菜单 + 滑条拖动
    const Vec2 realWin = win_.windowPosScreenDip();
    const Vec2 ptWin{cur.x - realWin.x, cur.y - realWin.y};
    if (menu_) {
      const bool cursorInMenu = menu_->isOpen() &&
          (inRect(menu_->mainRect(), ptWin) || (menu_->isSubOpen() && inRect(menu_->subRect(), ptWin)));
      menu_->tick(cursorInMenu);          // 基准 checkMenuDismiss L1325-1331
      checkHoverOpenSub(ptWin);           // 基准 miInter mouseenter L1377-1381
      if (sliderDragging_) {              // 基准 sizeRange input L1440-1446
        const double pct = menu_->sliderPct(ptWin.x);
        menu_->setSliderPct(pct);
        applyScale(pct);
      }
    }

    // 帧构建（窗口域）→ 穿透判定 → 渲染（脏标记 + sleep 80ms 降频）
    Frame frame;
    buildScene(frame, ptWin);
    updateClickThrough(frame, cur, realWin);
    const bool sleepSkip = st_.state == "sleep" && (frameIdx_ % 2 == 1);
    if (!sleepSkip && (!hasLastFrame_ || !sameFrame(frame, lastFrame_))) {
      gfx_.render(frame, static_cast<double>(curDpi_) / 96.0);
      lastFrame_ = frame;
      hasLastFrame_ = true;
    }
    ++frameIdx_;

    pumpPipe();
    if (quit_) break;
    saveConfigThrottled();
    maintainScreens();

    win_.waitTick(kTickMs);
  }
  return 0;
}

void App::maintainScreens() {
  const std::uint64_t now = GetTickCount64();
  if (now - screensCheckMs_ < 500) return;
  screensCheckMs_ = now;
  win_.refreshScreens();
  const std::uint32_t dpi = win_.windowDpi();
  if (dpi != curDpi_) {  // 换屏 DPI 变化：重设物理尺寸 + 重建 D2D 目标
    curDpi_ = dpi;
    win_.setWindowSizeDip(static_cast<double>(kWinMaxW), static_cast<double>(kWinMaxH));
    gfx_.resize(static_cast<std::uint32_t>(dipToPhys(kWinMaxW, dpi)),
                static_cast<std::uint32_t>(dipToPhys(kWinMaxH, dpi)));
  }
}

void App::handleWinEvents() {
  for (const WinEvent& e : win_.drainEvents()) {
    const Vec2 realWin = win_.windowPosScreenDip();
    switch (e.kind) {
      case WinEvent::Kind::LDown: {
        const Vec2 ptWin{e.ptScreen.x - realWin.x, e.ptScreen.y - realWin.y};
        // ① 菜单内按下（基准 .mi click 需要 down/up 同元素；document mousedown 不收菜单内点击）
        if (menu_ && menu_->isOpen() &&
            (inRect(menu_->mainRect(), ptWin) ||
             (menu_->isSubOpen() && inRect(menu_->subRect(), ptWin)))) {
          menuDownHit_ = menu_->hit(ptWin);
          if (menuDownHit_->kind == MenuHitResult::Kind::SizeRow) {
            // 滑条拖动：捕获指针防移出窗口后丢 up（同 grab 兜底逻辑）
            sliderDragging_ = true;
            win_.setCapture(true);
            grabbing_ = true;
          }
          break;
        }
        // ② 菜单外按下：收菜单（基准 pointerdown L1237 hideMenus + document mousedown L1456）
        if (menu_ && menu_->isOpen()) menu_->hide();
        // ③ 蛙画布区域（#win 矩形）→ grab 流程；窗口其余透明区仅收菜单（基准 winEl/body 分工）
        const double winW = jsRound(260.0 * st_.k), winH = jsRound(258.0 * st_.k);
        const double offX = jsRound((kWinMaxW - winW) / 2.0), offY = jsRound((kWinMaxH - winH) / 2.0);
        if (ptWin.x >= offX && ptWin.x <= offX + winW && ptWin.y >= offY && ptWin.y <= offY + winH) {
          // 账本 #6：markAwake 由 tickCore click 分支承担（LeftBelly 帧），此处勿重复
          beginGrab(st_, e.ptScreen.x, e.ptScreen.y, winX_, winY_);  // 屏幕域 gp + 窗口期望位（L1241）
          if (st_.grab.has_value()) {
            if (st_.state == "sleep" || st_.state == "sleepy") {
              // 基线 L1239：睡眠/困倦 pointerdown 立即 wakeUp(true)；C++ 事件帧近似 →
              // 此处置 LeftBelly，下一帧 tickCore click 分支吓醒。downStartled_ 防本次
              // 按下的 LUp 再置一次「点一下」（基线睡眠 pointerup 无效果，终审 I-1）
              clickFrame_ = ClickKind::LeftBelly;
              downStartled_ = true;
            } else {
              pendingBelly_ = true;  // 「点一下」聚合：LUp 未 moved → LeftBelly（任务 3 约定）
            }
            win_.setCapture(true);
            grabbing_ = true;
          }
        }
        break;
      }
      case WinEvent::Kind::LUp: {
        // 菜单 click：down/up 同条目才触发（基准 .mi click 事件语义）
        if (menuDownHit_) {
          const Vec2 ptWin{e.ptScreen.x - realWin.x, e.ptScreen.y - realWin.y};
          MenuHitResult up = menu_->hit(ptWin);
          const bool sameEntry =
              up.kind == menuDownHit_->kind &&
              std::strcmp(up.act, menuDownHit_->act) == 0;
          if (sameEntry && up.kind == MenuHitResult::Kind::Act) runMenuAction(up);
          if (sameEntry && up.kind == MenuHitResult::Kind::Close) {
            menu_->hide();
            exitGracefully();  // 基准 miClose → host.close：落盘+发 closed+退出
          }
          menuDownHit_.reset();
        }
        if (sliderDragging_) {
          sliderDragging_ = false;
          grabbing_ = false;
        }
        pendingBelly_ = false;
        // grab 清理（基准 pointerup L1272-1281：drag → finishDrag；grab 无条件清）
        if (st_.grab.has_value()) {
          if (!st_.moved && !downStartled_) clickFrame_ = ClickKind::LeftBelly;  // 「点一下」（moved 后松开不置；睡眠吓醒按下已置，任务 3 + 终审 I-1）
          releaseGrab(st_, rng_);
        }
        downStartled_ = false;
        win_.setCapture(false);
        grabbing_ = false;
        break;
      }
      case WinEvent::Kind::RMenu:
        // 基准 contextmenu L1307-1310 → showMainMenu(clickPt 屏幕域)
        if (menu_) {
          const ScreenDpi* home = screenAtX(win_.screens(), st_.fx);
          const Rect h = home ? home->dip : win_.virtRect();
          menu_->layout(e.ptScreen, h,
                        Rect{realWin.x, realWin.x + kWinMaxW, realWin.y, realWin.y + kWinMaxH});
        }
        break;
      case WinEvent::Kind::CaptureLost:
        // 兜底（审查重点 1，基准 pointercancel L1289-1292 教训）：捕获被系统抢走而 up 没来 →
        // 清 grab + 复位交互态，下一帧穿透判定恢复正常（防 grab 残留导致穿透卡死）
        if (st_.grab.has_value()) releaseGrab(st_, rng_);
        grabbing_ = false;
        sliderDragging_ = false;
        pendingBelly_ = false;
        downStartled_ = false;
        menuDownHit_.reset();
        break;
      case WinEvent::Kind::Esc:
        if (!pipeOn_) quit_ = true;  // 开发预览降级模式专用退出（管道模式忽略）
        break;
    }
  }
}

void App::collectInput(TickInput& in) {
  in.cursorInWin = win_.cursorScreenDip();  // 屏幕 DIP 域（与 fx/fy 同域，公式只依赖差值）
  in.menuOpen = menu_ && menu_->isOpen();
  const ScreenDpi* home = screenAtX(win_.screens(), st_.fx);
  in.homeRect = home ? home->dip : win_.virtRect();
  in.virtRect = win_.virtRect();
  in.click = ClickKind::None;
}

void App::applyPos() {
  // 基准 winPosFor L297-300：窗口中心与青蛙中心重合 → 常量偏移
  const double x = jsRound(st_.fx - kWinMaxW / 2.0);
  const double y = jsRound(st_.fy - kWinMaxH / 2.0);
  if (x != winX_ || y != winY_) {
    winX_ = x;
    winY_ = y;
    win_.setWindowPosDip(x, y);
  }
}

void App::buildScene(Frame& f, const Vec2& ptWin) {
  f = buildFrame(st_, gfx_);
  // 场景域 → 窗口域平移（基准 #win 居中偏移：WIN_W=round(260K)，OFF=round((560-WIN_W)/2)）
  const double K = st_.k;
  const double winW = jsRound(260.0 * K), winH = jsRound(258.0 * K);
  const double offX = jsRound((kWinMaxW - winW) / 2.0), offY = jsRound((kWinMaxH - winH) / 2.0);
  for (ShapeCmd& c : f.cmds) {
    switch (c.kind) {
      case ShapeCmd::Kind::Ellipse:
        c.cx += offX; c.cy += offY;
        break;
      case ShapeCmd::Kind::QuadPath:
        for (auto& q : c.quads) {
          q[0] += offX; q[1] += offY; q[2] += offX; q[3] += offY;
        }
        break;
      case ShapeCmd::Kind::Line:
        c.x1 += offX; c.y1 += offY; c.x2 += offX; c.y2 += offY;
        break;
      case ShapeCmd::Kind::RoundRect:
        c.x += offX; c.y += offY;
        break;
      case ShapeCmd::Kind::Text:
        c.cx += offX; c.cy += offY;
        break;
    }
  }
  if (menu_ && menu_->isOpen()) buildMenuCmds(f, ptWin);
}

void App::buildMenuCmds(Frame& f, const Vec2& ptWin) {
  MenuModel& m = *menu_;
  // hover 条目（与 hit 同口径：含 margin 区，宁可多收）
  int hoverMain = -1, hoverSub = -1;
  for (int i = 0; i < m.mainCount(); ++i)
    if (inRect(m.mainEntryRect(i), ptWin)) hoverMain = i;
  if (m.isSubOpen())
    for (int i = 0; i < m.subCount(); ++i)
      if (inRect(m.subEntryRect(i), ptWin)) hoverSub = i;

  // ── 主菜单 ──
  const Rect mr = m.mainRect();
  f.cmds.push_back(mkRect(mr.l, mr.t, mr.r - mr.l, mr.b - mr.t, menu_css::kRadius,
                          menu_css::kBg, menu_css::kBorderCol, static_cast<float>(menu_css::kBorder)));
  for (int i = 0; i < m.mainCount(); ++i) {
    const MenuEntry e = m.mainEntry(i);
    const Rect r = m.mainEntryRect(i);
    if (e.kind == MenuEntryKind::Sep) {
      // .sep：高 1px 横线，左右 margin 10
      const double cy = (r.t + r.b) / 2;
      ShapeCmd s;
      s.kind = ShapeCmd::Kind::Line;
      s.x1 = r.l + menu_css::kItemMarginH + menu_css::kSepMarginH;
      s.x2 = r.r - menu_css::kItemMarginH - menu_css::kSepMarginH;
      s.y1 = s.y2 = cy;
      s.stroke = true; s.strokeArgb = menu_css::kSepCol; s.strokeW = static_cast<float>(menu_css::kSepH);
      f.cmds.push_back(s);
      continue;
    }
    // Item 本体（margin 内缩 4px；hover 高亮圆角 6）
    const double bx = r.l + menu_css::kItemMarginH, bw = r.r - r.l - menu_css::kItemMarginH * 2;
    const bool hover = i == hoverMain;
    f.cmds.push_back(mkRect(bx, r.t + menu_css::kItemMarginV, bw,
                            r.b - r.t - menu_css::kItemMarginV * 2, menu_css::kItemRadius,
                            hover ? menu_css::kHoverBg : 0, 0, 0));
    // 文字：左对齐（padding-left 14），Text cmd 为居中锚 → cx = 左锚 + 文本宽/2
    const double leftX = bx + menu_css::kItemPadL;
    const double baseline = r.t + menu_css::kItemMarginV + menu_css::kItemPadTB +
                            kTextBaselineNudge * menu_css::kFontPx;
    const double tw = gfx_.measureText(e.label, menu_css::kFontPx);
    f.cmds.push_back(mkText(e.label, leftX + tw / 2, baseline, menu_css::kFontPx,
                            hover ? menu_css::kHoverText : menu_css::kTextCol, false));
  }

  // ── 子菜单 ──
  if (!m.isSubOpen()) return;
  const Rect sr = m.subRect();
  f.cmds.push_back(mkRect(sr.l, sr.t, sr.r - sr.l, sr.b - sr.t, menu_css::kRadius,
                          menu_css::kBg, menu_css::kBorderCol, static_cast<float>(menu_css::kBorder)));
  for (int i = 0; i < m.subCount(); ++i) {
    const MenuEntry e = m.subEntry(i);
    const Rect r = m.subEntryRect(i);
    if (e.kind == MenuEntryKind::Sep) {
      const double cy = (r.t + r.b) / 2;
      ShapeCmd s;
      s.kind = ShapeCmd::Kind::Line;
      s.x1 = r.l + menu_css::kItemMarginH + menu_css::kSepMarginH;
      s.x2 = r.r - menu_css::kItemMarginH - menu_css::kSepMarginH;
      s.y1 = s.y2 = cy;
      s.stroke = true; s.strokeArgb = menu_css::kSepCol; s.strokeW = static_cast<float>(menu_css::kSepH);
      f.cmds.push_back(s);
      continue;
    }
    if (e.kind == MenuEntryKind::SizeRow) {
      // .sizerow（基准 HTML L110-114）：小🐸 + 轨道 + 大🐸🐸🐸 + 「NNN%」
      const double bx = r.l + menu_css::kItemMarginH, bw = r.r - r.l - menu_css::kItemMarginH * 2;
      const double cy = (r.t + r.b) / 2;
      const double labW = gfx_.measureText("\xF0\x9F\x90\xB8", menu_css::kLabFont);
      const double bigLabW = gfx_.measureText("\xF0\x9F\x90\xB8\xF0\x9F\x90\xB8\xF0\x9F\x90\xB8", menu_css::kLabBigFont);
      char pctBuf[16];
      std::snprintf(pctBuf, sizeof pctBuf, "%d%%", static_cast<int>(m.sliderPct() + 0.5));
      const double pctW = gfx_.measureText(pctBuf, menu_css::kPctFont);
      // 小🐸（x 全宽起点 + padL）
      f.cmds.push_back(mkText("\xF0\x9F\x90\xB8", bx + menu_css::kSizePadL + labW / 2,
                              cy + kTextBaselineNudge * menu_css::kLabFont / 2, menu_css::kLabFont,
                              menu_css::kTextCol, false));
      // 轨道（余段全宽）+ 填充段 + 拇指
      const Rect tr = m.trackRect();
      f.cmds.push_back(mkRect(tr.l, tr.t, tr.r - tr.l, tr.b - tr.t, menu_css::kTrackH / 2,
                              menu_css::kTrackRestCol, 0, 0));
      const double thumbX = tr.l + m.sliderX(m.sliderPct());
      if (thumbX - tr.l > menu_css::kThumbD / 2)
        f.cmds.push_back(mkRect(tr.l, tr.t, thumbX - menu_css::kThumbD / 2 - tr.l, tr.b - tr.t,
                                menu_css::kTrackH / 2, menu_css::kTrackFillCol, 0, 0));
      {
        ShapeCmd th;
        th.kind = ShapeCmd::Kind::Ellipse;
        th.cx = thumbX; th.cy = (tr.t + tr.b) / 2;
        th.rx = th.ry = menu_css::kThumbD / 2;
        th.fill = true; th.fillArgb = menu_css::kThumbCol;
        f.cmds.push_back(th);
      }
      // 大🐸🐸🐸 + pct（轨道右侧，gap 6）
      const double bigX = tr.r + menu_css::kSizeGap + bigLabW / 2;
      f.cmds.push_back(mkText("\xF0\x9F\x90\xB8\xF0\x9F\x90\xB8\xF0\x9F\x90\xB8", bigX,
                              cy + kTextBaselineNudge * menu_css::kLabBigFont / 2,
                              menu_css::kLabBigFont, menu_css::kTextCol, false));
      const double pctX = tr.r + menu_css::kSizeGap + bigLabW + menu_css::kSizeGap + pctW / 2;
      f.cmds.push_back(mkText(pctBuf, pctX, cy + kTextBaselineNudge * menu_css::kPctFont / 2,
                              menu_css::kPctFont, menu_css::kTextCol, true));  // .pct bold
      continue;
    }
    // Item：同主菜单
    const double bx = r.l + menu_css::kItemMarginH, bw = r.r - r.l - menu_css::kItemMarginH * 2;
    const bool hover = i == hoverSub;
    f.cmds.push_back(mkRect(bx, r.t + menu_css::kItemMarginV, bw,
                            r.b - r.t - menu_css::kItemMarginV * 2, menu_css::kItemRadius,
                            hover ? menu_css::kHoverBg : 0, 0, 0));
    const double leftX = bx + menu_css::kItemPadL;
    const double baseline = r.t + menu_css::kItemMarginV + menu_css::kItemPadTB +
                            kTextBaselineNudge * menu_css::kFontPx;
    const double tw = gfx_.measureText(e.label, menu_css::kFontPx);
    f.cmds.push_back(mkText(e.label, leftX + tw / 2, baseline, menu_css::kFontPx,
                            hover ? menu_css::kHoverText : menu_css::kTextCol, false));
  }
  // 菜单矩形注入穿透命中（账本 #9：菜单开时 hitAny 含 extraRects）
  f.extraRects.push_back(mr);
  f.extraRects.push_back(sr);
}

void App::checkHoverOpenSub(const Vec2& ptWin) {
  // 基准 miInter mouseenter L1377-1381：光标悬停「互动 ▸」条目 → 展开子菜单（幂等）
  if (!menu_ || !menu_->isOpen() || menu_->isSubOpen()) return;
  if (inRect(menu_->mainEntryRect(0), ptWin)) menu_->openSub();
}

void App::updateClickThrough(const Frame& f, const Vec2& cursor, const Vec2& realWin) {
  // 基准 checkClickThrough L364-384：抓取期间强制非穿透（防捕获丢失/事件断流）；
  // 其余按当帧命中几何；setClickThrough 内部仅状态变化时改 style
  const bool inside = grabbing_ ||
      hitAny(f, Vec2{cursor.x - realWin.x, cursor.y - realWin.y}, &gfx_);
  win_.setClickThrough(!inside);
}

void App::runMenuAction(const MenuHitResult& hit) {
  // 基准 L1447-1455：ensureAwake + (wander→toggleWander | 其余→runAction) + hideMenus
  ensureAwake(st_, rng_);
  if (std::strcmp(hit.act, "wander") == 0) {
    st_.wander = !st_.wander;
    menu_->setWander(st_.wander);
    cfgDirty_ = true;  // 基准 toggleWander L537-541 末尾 saveConfig
  } else {
    const ScreenDpi* home = screenAtX(win_.screens(), st_.fx);
    runAction(st_, rng_, hit.act, home ? home->dip : win_.virtRect());
  }
  menu_->hide();
}

void App::applyScale(double pct) {
  // 基准 applyScale L1424-1437：K clamp + fx clamp 归属屏 + fy clamp frogFyRange（virt 域）
  const double K = clamp(pct / 100.0, 0.5, 2.0);
  st_.k = K;
  const ScreenDpi* home = screenAtX(win_.screens(), st_.fx);
  const Rect h = home ? home->dip : win_.virtRect();
  st_.fx = clamp(st_.fx, h.l + kPetEdgeMargin, h.r - kPetEdgeMargin);
  const Rect virt = win_.virtRect();
  const double fyMin = virt.t + jsRound(80.0 * K);
  const double fyMax = virt.b - jsRound(kFrogCenterDy * K);
  st_.fy = clamp(st_.fy, fyMin, fyMax);
  applyPos();
  cfgDirty_ = true;  // 基准 L1437 saveConfig（1s 节流由 saveConfigThrottled 承担）
}

PetConfig App::currentCfg() const {
  PetConfig c;
  c.scale = jsRound(st_.k * 1000.0) / 1000.0;  // 基准 L210：Math.round(K*1000)/1000
  c.wander = st_.wander;
  c.pos = {jsRound(st_.fx), jsRound(st_.fy)};  // 基准 L213：位置记忆存脚底锚点（整数）
  return c;
}

void App::saveConfigThrottled() {
  // savePosIfMoved（基准 L229-235）：每 25 tick（1s@40ms）比对，位移超 4px 才落盘
  if (++posCheckTick_ >= 25) {
    posCheckTick_ = 0;
    const double x = jsRound(st_.fx), y = jsRound(st_.fy);
    if (std::fabs(lastSavedPos_.x - x) >= 4.0 || std::fabs(lastSavedPos_.y - y) >= 4.0)
      cfgDirty_ = true;
  }
  if (!cfgDirty_) return;
  const std::uint64_t now = GetTickCount64();
  if (saveTouched_ && now - lastSaveMs_ < 1000) return;  // 1s 节流（任务分派约定）
  saveConfig(configPath_, currentCfg());
  lastSavedPos_ = {jsRound(st_.fx), jsRound(st_.fy)};
  cfgDirty_ = false;
  lastSaveMs_ = now;
  saveTouched_ = true;
}

void App::pumpPipe() {
  if (!pipeOn_) return;
  while (auto m = pipe_.poll()) {
    switch (m->kind) {
      case ProtoMsg::Kind::Hello:
        // 账本 #10：hello 两字段 {"cmd":"hello","config":<路径>}；spawn 的 --config 一致时为幂等
        if (!m->config.empty()) configPath_ = utf8ToWide(m->config);
        break;
      case ProtoMsg::Kind::Celebrate:
        // 基线 L1509 宿主 celebrate → startRandomCelebrate：只冒气泡（DONE_LINES 随机话术，
        // 70 帧）不改状态——「任务完成只冒气泡、不做动作」；动画版 startCelebrate 不在此用
        startRandomCelebrate(st_, rng_);
        break;
      case ProtoMsg::Kind::Shutdown:
        exitGracefully();  // 落盘 + 发 closed + ExitProcess(0)
        break;
      default:
        break;  // 未知/非法消息向前兼容忽略
    }
  }
  if (pipe_.disconnected) exitGracefully();  // 审查重点 2：断线自杀 = shutdown 同一路径
}

void App::exitGracefully() {
  saveConfig(configPath_, currentCfg());        // 立即落盘（不走节流）
  if (pipeOn_) pipe_.sendLine(encodeClosed());  // 尽力发（断线时失败无害）
  ExitProcess(0);
}

} // namespace pet

// ── 原 window_win32.cpp ──
// window_win32.cpp — Win32 窗口宿主实现
// 穿透策略（基准 checkClickThrough L364-384 的 Win32 移植，审查重点 1）：
//   app 层每帧 hitAny → setClickThrough(仅状态变化时调 SetWindowLongPtrW + SWP_FRAMECHANGED)；
//   抓取期间 app 层强制不穿透（快拖时光标冲出窗口也不会丢捕获/停发事件）；
//   WM_CAPTURECHANGED 兜底清 grab（对应基准 pointercancel L1289-1292 教训：
//   捕获被系统抢走而 pointerup 没来 → grab 残留 → 穿透永远切不回来）。
//（原 include 区已统一至文件顶部）
namespace pet {
namespace {

// shcore.dll 动态加载（Win8.1+ 才有 GetDpiForMonitor；缺失回退 96/系统 DPI）
struct ShcoreApi {
  HRESULT (__stdcall* getDpiForMonitor)(HMONITOR, int, UINT*, UINT*) = nullptr;
  ShcoreApi() {
    HMODULE m = LoadLibraryW(L"shcore.dll");
    if (m) getDpiForMonitor = reinterpret_cast<decltype(getDpiForMonitor)>(
        reinterpret_cast<void*>(GetProcAddress(m, "GetDpiForMonitor")));
  }
};
const ShcoreApi kShcore;

// user32 GetDpiForWindow 动态加载（Win10 1607+；PerMonitorV2 下最准）
UINT dpiForWindowOrSystem(HWND hwnd) {
  using Fn = UINT(WINAPI*)(HWND);
  static Fn fn = []() -> Fn {
    HMODULE u = GetModuleHandleW(L"user32.dll");
    return u ? reinterpret_cast<Fn>(reinterpret_cast<void*>(GetProcAddress(u, "GetDpiForWindow")))
             : nullptr;
  }();
  if (fn) return fn(hwnd);
  HDC dc = GetDC(nullptr);
  UINT dpi = static_cast<UINT>(GetDeviceCaps(dc, LOGPIXELSX));
  ReleaseDC(nullptr, dc);
  return dpi;
}

// EnumDisplayMonitors 回调数据
struct EnumCtx {
  std::vector<ScreenDpi>* out;
  Rect* virt;
};
BOOL CALLBACK monitorEnum(HMONITOR hMon, HDC, LPRECT, LPARAM lParam) {
  auto* e = reinterpret_cast<EnumCtx*>(lParam);
  MONITORINFO mi{};
  mi.cbSize = sizeof mi;
  if (!GetMonitorInfoW(hMon, &mi)) return TRUE;
  const RECT& r = mi.rcMonitor;
  // 该屏 DPI（物理）→ 物理 rect 按「本屏 DPI」换算成 DIP rect（对齐 Electron 每屏独立
  // scaleFactor 的口径：每块屏的 bounds 都是自己的 DIP 域）
  UINT dpi = 96;
  if (kShcore.getDpiForMonitor) {
    UINT dx = 0, dy = 0;
    if (SUCCEEDED(kShcore.getDpiForMonitor(hMon, 0 /*MDT_EFFECTIVE_DPI*/, &dx, &dy)) && dx)
      dpi = dx;
  }
  ScreenDpi s;
  s.dip = {physToDip(static_cast<double>(r.left), dpi),
           physToDip(static_cast<double>(r.right), dpi),
           physToDip(static_cast<double>(r.top), dpi),
           physToDip(static_cast<double>(r.bottom), dpi)};
  s.dpi = dpi;
  e->out->push_back(s);
  // virt = 各屏 DIP 并集（基准 virt 为虚拟桌面并集）
  e->virt->l = std::min(e->virt->l, s.dip.l);
  e->virt->t = std::min(e->virt->t, s.dip.t);
  e->virt->r = std::max(e->virt->r, s.dip.r);
  e->virt->b = std::max(e->virt->b, s.dip.b);
  return TRUE;
}

} // namespace

WindowWin32::~WindowWin32() {
  if (timer_) CloseHandle(timer_);
  if (hwnd_) DestroyWindow(hwnd_);
}

bool WindowWin32::create(HINSTANCE hInst) {
  hinst_ = hInst;
  // PerMonitorV2（Win10 1703+），失败逐级回退
  using SetCtxFn = BOOL(WINAPI*)(DPI_AWARENESS_CONTEXT);
  if (HMODULE u = GetModuleHandleW(L"user32.dll")) {
    auto setCtx = reinterpret_cast<SetCtxFn>(reinterpret_cast<void*>(
        GetProcAddress(u, "SetProcessDpiAwarenessContext")));
    if (setCtx && setCtx(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2)) {
      // ok
    } else {
      auto setAware = reinterpret_cast<BOOL(WINAPI*)()>(reinterpret_cast<void*>(
          GetProcAddress(u, "SetProcessDPIAware")));
      if (setAware) setAware();
    }
  }

  WNDCLASSEXW wc{};
  wc.cbSize = sizeof wc;
  wc.style = CS_HREDRAW | CS_VREDRAW;
  wc.lpfnWndProc = &WindowWin32::wndProc;
  wc.hInstance = hInst;
  wc.hCursor = LoadCursorW(nullptr, IDC_ARROW);
  wc.lpszClassName = className_;
  if (!RegisterClassExW(&wc)) return false;

  refreshScreens();
  windowDpiCache_ = dpiAt({screens_.empty() ? Vec2{0, 0} : Vec2{(screens_[0].dip.l + screens_[0].dip.r) / 2,
                                                                (screens_[0].dip.t + screens_[0].dip.b) / 2}});
  // 560×660 DIP → 物理（本屏 DPI；WS_POPUP 无边框，客户区=窗口尺寸）
  const double wDip = static_cast<double>(kWinMaxW), hDip = static_cast<double>(kWinMaxH);
  const int wPhys = jsRoundI(dipToPhys(wDip, windowDpiCache_));
  const int hPhys = jsRoundI(dipToPhys(hDip, windowDpiCache_));

  DWORD style = WS_POPUP;
  // DComp 路线：NOREDIRECTIONBITMAP（GPU 合成 per-pixel alpha）；穿透 = LAYERED|TRANSPARENT
  // 动态双切（基准 Electron setIgnoreMouseEvents 同款，Chromium SetClickthrough 实现）
  DWORD exStyle = WS_EX_NOREDIRECTIONBITMAP | WS_EX_TOPMOST | WS_EX_TOOLWINDOW;
  hwnd_ = CreateWindowExW(exStyle, className_, L"呱呱", style, CW_USEDEFAULT, CW_USEDEFAULT,
                          wPhys, hPhys, nullptr, nullptr, hInst, this);
  if (!hwnd_) return false;
  // layered 窗口 ULW 前无内容=完全透明 → 先 SW_SHOWNA 不激活显示，无白闪
  ShowWindow(hwnd_, SW_SHOWNA);
  return true;
}

void WindowWin32::refreshScreens() {
  screens_.clear();
  virt_ = Rect{1e18, -1e18, 1e18, -1e18};
  EnumCtx e{&screens_, &virt_};
  EnumDisplayMonitors(nullptr, nullptr, &monitorEnum, reinterpret_cast<LPARAM>(&e));
  if (screens_.empty()) {
    // 无显示器枚举结果（理论不可达）：主屏全屏兜底
    screens_.push_back({{0.0, 1920.0, 0.0, 1040.0}, 96});
    virt_ = screens_[0].dip;
  }
}

std::uint32_t WindowWin32::windowDpi() const {
  if (!hwnd_) return 96;
  return dpiForWindowOrSystem(hwnd_);
}

Vec2 WindowWin32::cursorScreenDip() const {
  POINT p{};
  if (!GetCursorPos(&p)) return {-9999.0, -9999.0};
  const std::uint32_t dpi = dpiForPoint(screens_, {static_cast<double>(p.x), static_cast<double>(p.y)});
  return {physToDip(static_cast<double>(p.x), dpi), physToDip(static_cast<double>(p.y), dpi)};
}

void WindowWin32::setWindowPosDip(double x, double y) {
  if (!hwnd_) return;
  const std::uint32_t dpi = windowDpi();
  SetWindowPos(hwnd_, nullptr, jsRoundI(dipToPhys(x, dpi)), jsRoundI(dipToPhys(y, dpi)),
               0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE);
}

void WindowWin32::setWindowSizeDip(double w, double h) {
  if (!hwnd_) return;
  const std::uint32_t dpi = windowDpi();
  SetWindowPos(hwnd_, nullptr, 0, 0, jsRoundI(dipToPhys(w, dpi)), jsRoundI(dipToPhys(h, dpi)),
               SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE);
}

Vec2 WindowWin32::windowPosScreenDip() const {
  RECT r{};
  if (!hwnd_ || !GetWindowRect(hwnd_, &r)) return {0.0, 0.0};
  const std::uint32_t dpi = dpiForPoint(screens_, {static_cast<double>(r.left), static_cast<double>(r.top)});
  return {physToDip(static_cast<double>(r.left), dpi), physToDip(static_cast<double>(r.top), dpi)};
}

Vec2 WindowWin32::clientSizeDip() const {
  RECT r{};
  if (!hwnd_ || !GetClientRect(hwnd_, &r)) return {0.0, 0.0};
  const std::uint32_t dpi = windowDpi();
  return {physToDip(static_cast<double>(r.right - r.left), dpi),
          physToDip(static_cast<double>(r.bottom - r.top), dpi)};
}

void WindowWin32::setClickThrough(bool on) {
  if (on == clickThrough_ || !hwnd_) return;   // 仅状态变化时改 style（基准 L383-384）
  clickThrough_ = on;
  LONG_PTR ex = GetWindowLongPtrW(hwnd_, GWL_EXSTYLE);
  if (on) ex |= WS_EX_LAYERED | WS_EX_TRANSPARENT;   // 穿透 = 双标志（Electron 同款）
  else ex &= ~(WS_EX_LAYERED | WS_EX_TRANSPARENT);
  SetWindowLongPtrW(hwnd_, GWL_EXSTYLE, ex);
  // style 变更生效需要一次重算（不移动/不改尺寸/不激活）
  SetWindowPos(hwnd_, nullptr, 0, 0, 0, 0,
               SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED);
}

void WindowWin32::setCapture(bool on) {
  if (!hwnd_) return;
  if (on) SetCapture(hwnd_);
  else ReleaseCapture();
}

std::vector<WinEvent> WindowWin32::drainEvents() {
  return std::exchange(events_, {});
}

bool WindowWin32::createTimer() {
  if (timer_) return true;
  timer_ = CreateWaitableTimerW(nullptr, FALSE, nullptr);
  return timer_ != nullptr;
}

bool WindowWin32::waitTick(std::uint32_t ms) {
  if (!timer_) return false;
  LARGE_INTEGER due{};
  due.QuadPart = -static_cast<LONGLONG>(ms) * 10000;  // 相对时间（100ns 单位）
  if (!SetWaitableTimer(timer_, &due, 0, nullptr, nullptr, FALSE)) return false;
  for (;;) {
    DWORD w = MsgWaitForMultipleObjects(1, &timer_, FALSE, INFINITE, QS_ALLINPUT);
    if (w == WAIT_OBJECT_0) return true;          // timer 到期 → 逻辑 tick
    if (w == WAIT_OBJECT_0 + 1) {                 // 有消息：全部分发后继续等
      MSG m{};
      while (PeekMessageW(&m, nullptr, 0, 0, PM_REMOVE)) {
        TranslateMessage(&m);
        DispatchMessageW(&m);
      }
      continue;
    }
    return false;                                  // 异常（句柄废弃等）
  }
}

LRESULT CALLBACK WindowWin32::wndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
  WindowWin32* self = nullptr;
  if (msg == WM_NCCREATE) {
    auto* cs = reinterpret_cast<CREATESTRUCTW*>(lp);
    self = static_cast<WindowWin32*>(cs->lpCreateParams);
    SetWindowLongPtrW(hwnd, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(self));
  } else {
    self = reinterpret_cast<WindowWin32*>(GetWindowLongPtrW(hwnd, GWLP_USERDATA));
  }
  if (self) self->onMessage(msg, wp, lp);
  return DefWindowProcW(hwnd, msg, wp, lp);
}

void WindowWin32::onMessage(UINT msg, WPARAM wp, LPARAM lp) {
  switch (msg) {
    case WM_LBUTTONDOWN: {
      // lp = 客户区物理坐标；WS_POPUP 无边框 → 客户区原点 = 窗口原点，加窗口左上角得屏幕物理
      RECT wr{};
      GetWindowRect(hwnd_, &wr);
      const double sx = static_cast<double>(wr.left + GET_X_LPARAM(lp));
      const double sy = static_cast<double>(wr.top + GET_Y_LPARAM(lp));
      const std::uint32_t dpi = dpiForPoint(screens_, {sx, sy});
      events_.push_back({WinEvent::Kind::LDown,
                         {physToDip(sx, dpi), physToDip(sy, dpi)}});
      break;
    }
    case WM_LBUTTONUP:
      // C2（审查）：up 必须与 down 同一换算路径提取客户区坐标——app 层 LUp 用
      // ptScreen 做「菜单 down/up 同条目」判定，丢坐标（push {0,0}）导致菜单项
      // 点击永远无法触发。up 时窗口可能已被拖动，取当前 GetWindowRect
      {
        RECT wr{};
        GetWindowRect(hwnd_, &wr);
        const double sx = static_cast<double>(wr.left + GET_X_LPARAM(lp));
        const double sy = static_cast<double>(wr.top + GET_Y_LPARAM(lp));
        const std::uint32_t dpi = dpiForPoint(screens_, {sx, sy});
        events_.push_back({WinEvent::Kind::LUp,
                           {physToDip(sx, dpi), physToDip(sy, dpi)}});
      }
      break;
    case WM_CONTEXTMENU: {
      // 基准 contextmenu 事件（右键释放后触发）；lParam = 屏幕物理坐标
      const double x = static_cast<double>(GET_X_LPARAM(lp));
      const double y = static_cast<double>(GET_Y_LPARAM(lp));
      const std::uint32_t dpi = dpiForPoint(screens_, {x, y});
      events_.push_back({WinEvent::Kind::RMenu,
                         {physToDip(x, dpi), physToDip(y, dpi)}});
      break;
    }
    case WM_CAPTURECHANGED:
      // 兜底（审查重点 1）：捕获被系统抢走（Alt+Tab/通知中心等）而 up 没来 →
      // app 层清 grab 并恢复穿透判定，防止 grab 残留导致穿透卡死
      events_.push_back({WinEvent::Kind::CaptureLost, {}});
      break;
    case WM_KEYUP:
      if (wp == VK_ESCAPE) events_.push_back({WinEvent::Kind::Esc, {}});  // 开发预览模式退出键
      break;
    case WM_DESTROY:
      PostQuitMessage(0);
      break;
    default:
      break;
  }
}

} // namespace pet

// ── 原 gfx_d2d.cpp ──
// gfx_d2d.cpp — D2D 渲染实现（DirectComposition 路线，COM 细节全部隔离在此 TU）
// 管线：D3D11(BGRA)→IDXGIDevice→ID2D1Factory→CreateDxgiSurfaceRenderTarget（离屏纹理，
//       flip 模型与 surface RT 不兼容——每帧 CopyResource 进交换链后台缓冲，见 resize 注）
//       →IDXGIFactory2→CreateSwapChainForComposition(premultiplied alpha)→DComp target/visual。
// 工程记录（重要）：① 早期全部「黑屏」实验的共同根因是窗口从未 ShowWindow（隐藏窗口无合成
//   输出，ULW/DComp 两路线皆然），修复后 DComp 路线恢复验证通过；② flip 模型需要离屏中转；
//   ③ MinGW 头缺 ID2D1Device1 → 用 D2D1.0 经典 interop 接口。
// 账本留痕落实：
//   #1 QuadPath quads[0]={起点×4} 零长首段 → BeginFigure 后跳过，二次段全部升三次绘制；
//   #2 Text 存 SVG 基线 y → DWrite 以基线原点绘制（layout 取 lineMetrics.baseline 反推
//      origin.y），字号=场景域 px，字体「Microsoft YaHei UI」，boldText 选字重。
//（原 include 区已统一至文件顶部）

namespace pet {
namespace {

// 迷你 COM RAII
template <class T>
struct ComPtr {
  T* p = nullptr;
  ComPtr() = default;
  ComPtr(const ComPtr&) = delete;
  ComPtr& operator=(const ComPtr&) = delete;
  ComPtr(ComPtr&& o) noexcept : p(o.p) { o.p = nullptr; }
  ComPtr& operator=(ComPtr&& o) noexcept {
    if (this != &o) { reset(); p = o.p; o.p = nullptr; }
    return *this;
  }
  ~ComPtr() { reset(); }
  void reset() { if (p) { p->Release(); p = nullptr; } }
  T** operator&() { return &p; }
  T* operator->() const { return p; }
  explicit operator bool() const { return p != nullptr; }
};

inline D2D1_COLOR_F argbColor(std::uint32_t argb, float opacity = 1.f) {
  return D2D1_COLOR_F{
      static_cast<float>((argb >> 16) & 0xFF) / 255.f,
      static_cast<float>((argb >> 8) & 0xFF) / 255.f,
      static_cast<float>(argb & 0xFF) / 255.f,
      static_cast<float>((argb >> 24) & 0xFF) / 255.f * opacity};
}

constexpr wchar_t kFontFamily[] = L"Microsoft YaHei UI";

// I3（审查）：gfx 链路失败诊断——-mwindows 下无控制台，OutputDebugStringW 是唯一可观测
// 通道（DebugView/调试器可捕获）；调用点覆盖 factory/device/swapchain/RT 创建与 EndDraw/Present
void gfxDiag(const char* what, HRESULT hr) {
  wchar_t whatW[64];
  int n = MultiByteToWideChar(CP_UTF8, 0, what, -1, whatW, 64);  // 含终止符
  if (n <= 0) { whatW[0] = L'?'; whatW[1] = L'\0'; }
  wchar_t tail[48];
  std::swprintf(tail, 48, L" failed hr=0x%08lX\n", static_cast<unsigned long>(hr));
  OutputDebugStringW((std::wstring(L"[pet-gfx] ") + whatW + tail).c_str());
}

inline std::wstring utf8ToWide_gfx(const std::string& s) {
  if (s.empty()) return {};
  int n = MultiByteToWideChar(CP_UTF8, 0, s.c_str(), static_cast<int>(s.size()), nullptr, 0);
  std::wstring w;
  if (n <= 0) return w;
  w.resize(static_cast<std::size_t>(n));
  MultiByteToWideChar(CP_UTF8, 0, s.c_str(), static_cast<int>(s.size()), w.data(), n);
  return w;
}

} // namespace

struct GfxD2D::Impl {
  ComPtr<ID3D11Device> d3dDevice;
  ComPtr<ID3D11DeviceContext> d3dCtx;
  ComPtr<IDXGIDevice> dxgiDevice;
  ComPtr<ID2D1Factory> factory;
  ComPtr<ID2D1RenderTarget> ctx;          // 画在离屏纹理的渲染目标
  ComPtr<ID3D11Texture2D> offscreen;      // 离屏渲染纹理（flip 兼容中转）
  ComPtr<ID3D11Texture2D> backBuffer;     // 交换链后台缓冲（每帧重取，flip 轮转）
  ComPtr<IDXGISwapChain1> swapchain;
  ComPtr<IDCompositionDevice> dcompDevice;
  ComPtr<IDCompositionTarget> dcompTarget;
  ComPtr<IDCompositionVisual> dcompVisual;
  ComPtr<IDWriteFactory> dwFactory;
  std::map<std::uint64_t, ComPtr<ID2D1SolidColorBrush>> brushes;
  // 缓存键 64 位无碰撞（审查 M6 并入 C1）：高 32 位 argb、低 32 位量化 opacity
  // （旧键 argb^(op<<24) 存在 XOR 碰撞）
  std::uint32_t physW = 0, physH = 0;
  bool endDrawDiagDone_ = false;   // EndDraw 失败一次性诊断（防每帧刷屏）
  bool presentDiagDone_ = false;   // GetBuffer/Present 失败一次性诊断

  // I2（审查）：文本对象缓存——render Text 分支与 measureText 每帧
  // CreateTextFormat+CreateTextLayout 是 sleep CPU 未达标的主要可消除项。
  // 键 (text,fontSize,weight)，LRU 上限 32 防膨胀。DWrite 对象由 factory 创建、
  // 不绑定 RenderTarget，resize 重建 RT 时本缓存无需失效（brush 才需要，见 resize）。
  struct TextKey {
    std::wstring text;
    float fontSize;
    bool bold;
    bool operator<(const TextKey& o) const {
      if (text != o.text) return text < o.text;
      if (fontSize != o.fontSize) return fontSize < o.fontSize;
      return bold < o.bold;
    }
    bool operator==(const TextKey& o) const {  // list::remove（LRU 触碰/淘汰）所需
      return text == o.text && fontSize == o.fontSize && bold == o.bold;
    }
  };
  struct TextEntry {
    ComPtr<IDWriteTextFormat> fmt;
    ComPtr<IDWriteTextLayout> layout;
  };
  static constexpr std::size_t kTextCacheMax = 32;
  std::map<TextKey, TextEntry> textCache;
  std::list<TextKey> textLru;  // front = 最近使用

  IDWriteTextLayout* textLayout(const std::wstring& wtext, float fs, bool bold) {
    const TextKey key{wtext, fs, bold};
    auto it = textCache.find(key);
    if (it != textCache.end()) {
      textLru.remove(key);  // LRU 触碰：O(n)，n≤32 可接受
      textLru.push_front(key);
      return it->second.layout.p;
    }
    ComPtr<IDWriteTextFormat> fmt;
    HRESULT hr = dwFactory->CreateTextFormat(
        kFontFamily, nullptr, bold ? DWRITE_FONT_WEIGHT_BOLD : DWRITE_FONT_WEIGHT_NORMAL,
        DWRITE_FONT_STYLE_NORMAL, DWRITE_FONT_STRETCH_NORMAL, fs, L"zh-CN", &fmt);
    if (FAILED(hr)) { gfxDiag("CreateTextFormat", hr); return nullptr; }
    fmt->SetWordWrapping(DWRITE_WORD_WRAPPING_NO_WRAP);
    ComPtr<IDWriteTextLayout> layout;
    hr = dwFactory->CreateTextLayout(wtext.c_str(), static_cast<UINT32>(wtext.size()),
                                     fmt.p, 10000.f, 10000.f, &layout);
    if (FAILED(hr)) { gfxDiag("CreateTextLayout", hr); return nullptr; }
    IDWriteTextLayout* raw = layout.p;  // move 前取出裸指针（ComPtr move 会置空源指针）
    textLru.push_front(key);
    textCache.emplace(key, TextEntry{std::move(fmt), std::move(layout)});
    if (textCache.size() > kTextCacheMax) {
      textCache.erase(textLru.back());  // 淘汰最久未用
      textLru.pop_back();
    }
    return raw;  // 缓存持有所有权，返回对象仍有效
  }

  ~Impl() { brushes.clear(); }

  ID2D1SolidColorBrush* brush(std::uint32_t argb, float opacity) {
    const std::uint64_t key = (static_cast<std::uint64_t>(argb) << 32) |
                              static_cast<std::uint32_t>(opacity * 255.f + 0.5f);
    auto it = brushes.find(key);
    if (it != brushes.end()) return it->second.p;
    D2D1_COLOR_F c = argbColor(argb, opacity);
    ComPtr<ID2D1SolidColorBrush> b;
    if (FAILED(ctx->CreateSolidColorBrush(c, &b))) { gfxDiag("CreateSolidColorBrush", E_FAIL); return nullptr; }
    ID2D1SolidColorBrush* raw = b.p;
    brushes.emplace(key, std::move(b));
    return raw;
  }
};

GfxD2D::~GfxD2D() { delete impl_; }

bool GfxD2D::init(HWND hwnd, std::uint32_t physW, std::uint32_t physH) {
  impl_ = new Impl();
  HRESULT hr;

  static const D3D_FEATURE_LEVEL levels[] = {D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0,
                                             D3D_FEATURE_LEVEL_10_1, D3D_FEATURE_LEVEL_10_0};
  hr = D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr,
                         D3D11_CREATE_DEVICE_BGRA_SUPPORT, levels, ARRAYSIZE(levels),
                         D3D11_SDK_VERSION, &impl_->d3dDevice, nullptr, &impl_->d3dCtx);
  if (FAILED(hr)) { gfxDiag("D3D11CreateDevice", hr); return false; }
  hr = impl_->d3dDevice->QueryInterface(IID_IDXGIDevice, reinterpret_cast<void**>(&impl_->dxgiDevice));
  if (FAILED(hr)) { gfxDiag("QI(IDXGIDevice)", hr); return false; }

  D2D1_FACTORY_OPTIONS fo{};
  hr = D2D1CreateFactory(D2D1_FACTORY_TYPE_SINGLE_THREADED, __uuidof(ID2D1Factory), &fo,
                         reinterpret_cast<void**>(&impl_->factory));
  if (FAILED(hr)) { gfxDiag("D2D1CreateFactory", hr); return false; }

  DXGI_SWAP_CHAIN_DESC1 scd{};
  scd.Width = physW; scd.Height = physH;
  scd.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
  scd.SampleDesc.Count = 1;
  scd.BufferUsage = DXGI_USAGE_RENDER_TARGET_OUTPUT;
  scd.BufferCount = 2;
  scd.SwapEffect = DXGI_SWAP_EFFECT_FLIP_SEQUENTIAL;
  scd.AlphaMode = DXGI_ALPHA_MODE_PREMULTIPLIED;
  ComPtr<IDXGIAdapter> adapter;
  impl_->dxgiDevice->GetAdapter(&adapter);
  ComPtr<IDXGIFactory2> dxgiFactory;
  adapter->GetParent(IID_IDXGIFactory2, reinterpret_cast<void**>(&dxgiFactory));
  if (!dxgiFactory) { gfxDiag("GetParent(IDXGIFactory2)", E_NOINTERFACE); return false; }
  hr = dxgiFactory->CreateSwapChainForComposition(impl_->d3dDevice.p, &scd, nullptr, &impl_->swapchain);
  if (FAILED(hr)) { gfxDiag("CreateSwapChainForComposition", hr); return false; }

  hr = DCompositionCreateDevice(impl_->dxgiDevice.p, __uuidof(IDCompositionDevice),
                                reinterpret_cast<void**>(&impl_->dcompDevice));
  if (FAILED(hr)) { gfxDiag("DCompositionCreateDevice", hr); return false; }
  hr = impl_->dcompDevice->CreateTargetForHwnd(hwnd, TRUE, &impl_->dcompTarget);
  if (FAILED(hr)) { gfxDiag("CreateTargetForHwnd", hr); return false; }
  hr = impl_->dcompDevice->CreateVisual(&impl_->dcompVisual);
  if (FAILED(hr)) { gfxDiag("CreateVisual", hr); return false; }
  impl_->dcompVisual->SetContent(impl_->swapchain.p);
  impl_->dcompTarget->SetRoot(impl_->dcompVisual.p);
  hr = impl_->dcompDevice->Commit();
  if (FAILED(hr)) { gfxDiag("DComp Commit", hr); return false; }

  hr = DWriteCreateFactory(DWRITE_FACTORY_TYPE_SHARED, __uuidof(IDWriteFactory),
                           reinterpret_cast<IUnknown**>(&impl_->dwFactory));
  if (FAILED(hr)) { gfxDiag("DWriteCreateFactory", hr); return false; }
  // 注：文本 Format/Layout 不在 init 预建，由 Impl::textLayout 按需缓存（I2）；
  // 原 init 预建的 dwBoldFmt/dwNormalFmt 从未被消费，随缓存方案移除（审查 M2 收敛）

  if (!resize(physW, physH)) return false;
  inited_ = true;
  return true;
}

bool GfxD2D::resize(std::uint32_t physW, std::uint32_t physH) {
  if (!impl_ || !impl_->swapchain) return false;
  impl_->ctx.reset();
  // C1（审查）：brush 全部由旧 RT 创建，D2D1.0 资源按 RT 域隔离——重建 RT 后旧 brush
  // 继续使用必触发 D2DERR_WRONG_RESOURCE_DOMAIN（PerMonitorV2 换屏场景 → 画面永久冻结）
  impl_->brushes.clear();
  impl_->offscreen.reset();
  impl_->backBuffer.reset();  // ResizeBuffers 前必须释放全部 buffer 引用（否则 DXGI_ERROR_INVALID_CALL）
  HRESULT hr = impl_->swapchain->ResizeBuffers(0, physW, physH, DXGI_FORMAT_UNKNOWN, 0);
  if (FAILED(hr)) { gfxDiag("ResizeBuffers", hr); return false; }
  hr = impl_->swapchain->GetBuffer(0, __uuidof(ID3D11Texture2D), reinterpret_cast<void**>(&impl_->backBuffer));
  if (FAILED(hr)) { gfxDiag("swapchain GetBuffer", hr); return false; }
  // 离屏渲染纹理：D2D1.0 surface RT 与 flip 模型不兼容（绑定死 buffer 0，Present 轮转后
  // 全画在不显示的缓冲上）→ 画到普通 render-target 纹理，每帧 CopyResource 进后台缓冲
  D3D11_TEXTURE2D_DESC td{};
  td.Width = physW; td.Height = physH;
  td.MipLevels = 1; td.ArraySize = 1;
  td.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
  td.SampleDesc.Count = 1;
  td.Usage = D3D11_USAGE_DEFAULT;
  td.BindFlags = D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE;
  hr = impl_->d3dDevice->CreateTexture2D(&td, nullptr, &impl_->offscreen);
  if (FAILED(hr)) { gfxDiag("CreateTexture2D(offscreen)", hr); return false; }
  ComPtr<IDXGISurface> surface;
  hr = impl_->offscreen->QueryInterface(__uuidof(IDXGISurface), reinterpret_cast<void**>(&surface));
  if (FAILED(hr)) { gfxDiag("QI(IDXGISurface)", hr); return false; }
  D2D1_RENDER_TARGET_PROPERTIES props{};
  props.type = D2D1_RENDER_TARGET_TYPE_HARDWARE;
  props.pixelFormat = {DXGI_FORMAT_B8G8R8A8_UNORM, D2D1_ALPHA_MODE_PREMULTIPLIED};
  props.dpiX = props.dpiY = 96.f;
  hr = impl_->factory->CreateDxgiSurfaceRenderTarget(surface.p, &props, &impl_->ctx);
  if (FAILED(hr)) { gfxDiag("CreateDxgiSurfaceRenderTarget", hr); return false; }
  impl_->physW = physW;
  impl_->physH = physH;
  return true;
}

// QuadPath → D2D 路径几何：跳过零长首段（quads[0]=隐式 moveTo），二次段升三次
//   cubic c1 = p0 + 2/3(c0−p0)、c2 = p1 + 2/3(c0−p1)（SVG→D2D 标准升阶公式）
static bool buildQuadPath(ID2D1Factory* factory,
                          const std::vector<std::array<double, 4>>& quads, double s,
                          ID2D1PathGeometry** out) {
  HRESULT hr = factory->CreatePathGeometry(out);
  if (FAILED(hr)) return false;
  ComPtr<ID2D1GeometrySink> sink;
  hr = (*out)->Open(&sink);
  if (FAILED(hr)) { (*out)->Release(); *out = nullptr; return false; }
  const double x0 = quads[0][2] * s, y0 = quads[0][3] * s;
  sink->BeginFigure(D2D1_POINT_2F{static_cast<FLOAT>(x0), static_cast<FLOAT>(y0)},
                    D2D1_FIGURE_BEGIN_FILLED);
  double px = x0, py = y0;
  for (std::size_t i = 1; i < quads.size(); ++i) {
    const auto& q = quads[i];
    const double cpx = q[0] * s, cpy = q[1] * s, ex = q[2] * s, ey = q[3] * s;
    const D2D1_BEZIER_SEGMENT seg{
        D2D1_POINT_2F{static_cast<FLOAT>(px + 2.0 / 3.0 * (cpx - px)),
                      static_cast<FLOAT>(py + 2.0 / 3.0 * (cpy - py))},
        D2D1_POINT_2F{static_cast<FLOAT>(ex + 2.0 / 3.0 * (cpx - ex)),
                      static_cast<FLOAT>(ey + 2.0 / 3.0 * (cpy - ey))},
        D2D1_POINT_2F{static_cast<FLOAT>(ex), static_cast<FLOAT>(ey)}};
    sink->AddBezier(&seg);
    px = ex; py = ey;
  }
  sink->EndFigure(D2D1_FIGURE_END_OPEN);
  hr = sink->Close();
  if (FAILED(hr)) { (*out)->Release(); *out = nullptr; return false; }
  return true;
}

void GfxD2D::render(const Frame& frame, double dpiScale) {
  if (!inited_) return;
  const float s = static_cast<float>(dpiScale);
  impl_->ctx->BeginDraw();
  impl_->ctx->Clear(D2D1_COLOR_F{0.f, 0.f, 0.f, 0.f});  // 背景清透 alpha 0

  for (const ShapeCmd& c : frame.cmds) {
    ID2D1SolidColorBrush* fill = c.fill ? impl_->brush(c.fillArgb, c.opacity) : nullptr;
    ID2D1SolidColorBrush* stroke = c.stroke ? impl_->brush(c.strokeArgb, c.opacity) : nullptr;
    if (c.fill && !fill) continue;
    if (c.stroke && !stroke) continue;
    const float strokeW = c.strokeW * s;

    switch (c.kind) {
      case ShapeCmd::Kind::Ellipse: {
        const D2D1_ELLIPSE el{
            D2D1_POINT_2F{static_cast<FLOAT>(c.cx * s), static_cast<FLOAT>(c.cy * s)},
            static_cast<FLOAT>(c.rx * s), static_cast<FLOAT>(c.ry * s)};
        if (c.rotateDeg != 0.0) {
          const D2D1_MATRIX_3X2_F t =
              D2D1::Matrix3x2F::Rotation(static_cast<FLOAT>(c.rotateDeg),
                                         D2D1_POINT_2F{el.point.x, el.point.y});
          impl_->ctx->SetTransform(t);
        }
        if (fill) impl_->ctx->FillEllipse(el, fill);
        if (stroke) impl_->ctx->DrawEllipse(el, stroke, strokeW, nullptr);
        if (c.rotateDeg != 0.0) impl_->ctx->SetTransform(D2D1::Matrix3x2F::Identity());
        break;
      }
      case ShapeCmd::Kind::QuadPath: {
        if (c.quads.empty()) break;
        ID2D1PathGeometry* geom = nullptr;
        if (!buildQuadPath(impl_->factory.p, c.quads, s, &geom)) break;
        if (fill) impl_->ctx->FillGeometry(geom, fill, nullptr);
        if (stroke) impl_->ctx->DrawGeometry(geom, stroke, strokeW, nullptr);
        geom->Release();
        break;
      }
      case ShapeCmd::Kind::Line:
        impl_->ctx->DrawLine(
            D2D1_POINT_2F{static_cast<FLOAT>(c.x1 * s), static_cast<FLOAT>(c.y1 * s)},
            D2D1_POINT_2F{static_cast<FLOAT>(c.x2 * s), static_cast<FLOAT>(c.y2 * s)},
            stroke ? stroke : fill, strokeW, nullptr);
        break;
      case ShapeCmd::Kind::RoundRect: {
        const D2D1_ROUNDED_RECT rr{
            D2D1_RECT_F{static_cast<FLOAT>(c.x * s), static_cast<FLOAT>(c.y * s),
                        static_cast<FLOAT>((c.x + c.w) * s), static_cast<FLOAT>((c.y + c.h) * s)},
            static_cast<FLOAT>(c.rx2 * s), static_cast<FLOAT>(c.ry2 * s)};
        if (fill) impl_->ctx->FillRoundedRectangle(rr, fill);
        if (stroke) impl_->ctx->DrawRoundedRectangle(rr, stroke, strokeW, nullptr);
        break;
      }
      case ShapeCmd::Kind::Text: {
        const std::wstring wtext = utf8ToWide_gfx(c.text);
        IDWriteTextLayout* layout =
            impl_->textLayout(wtext, static_cast<float>(c.fontSize), c.boldText);
        if (!layout) break;
        DWRITE_TEXT_METRICS tm{};
        layout->GetMetrics(&tm);
        DWRITE_LINE_METRICS lm[1]{};
        UINT32 lineCount = 0;
        FLOAT baseY = 0.f;
        if (SUCCEEDED(layout->GetLineMetrics(lm, 1, &lineCount)) && lineCount > 0)
          baseY = lm[0].baseline;
        const D2D1_POINT_2F origin{
            static_cast<FLOAT>(c.cx * s - tm.widthIncludingTrailingWhitespace * s / 2.f),
            static_cast<FLOAT>(c.cy * s - baseY * s)};
        impl_->ctx->DrawTextLayout(origin, layout, fill, D2D1_DRAW_TEXT_OPTIONS_NONE);
        break;
      }
    }
  }
  HRESULT ehr = impl_->ctx->EndDraw();
  if (FAILED(ehr)) {
    if (!impl_->endDrawDiagDone_) { gfxDiag("EndDraw", ehr); impl_->endDrawDiagDone_ = true; }
    return;
  }
  // flip 轮转：每帧重取「下一次 Present 将上屏」的后台缓冲再拷贝
  impl_->backBuffer.reset();
  HRESULT ghr = impl_->swapchain->GetBuffer(0, __uuidof(ID3D11Texture2D),
                                            reinterpret_cast<void**>(&impl_->backBuffer));
  if (FAILED(ghr) || !impl_->backBuffer.p) {
    if (!impl_->presentDiagDone_) { gfxDiag("frame GetBuffer", FAILED(ghr) ? ghr : E_FAIL);
                                   impl_->presentDiagDone_ = true; }
    return;  // 无后台缓冲引用时 CopyResource 必崩，跳过本帧
  }
  impl_->d3dCtx->CopyResource(impl_->backBuffer.p, impl_->offscreen.p);
  HRESULT prr = impl_->swapchain->Present(0, 0);
  if (FAILED(prr) && !impl_->presentDiagDone_) {
    gfxDiag("Present", prr);
    impl_->presentDiagDone_ = true;
  }
}

double GfxD2D::measureText(const std::string& text, double fontSizePx) {
  if (!inited_) return 0.0;
  const std::wstring wtext = utf8ToWide_gfx(text);
  IDWriteTextLayout* layout =
      impl_->textLayout(wtext, static_cast<float>(fontSizePx), true);  // 恒 bold（既有测宽口径）
  if (!layout) return 0.0;
  DWRITE_TEXT_METRICS tm{};
  layout->GetMetrics(&tm);
  return static_cast<double>(tm.widthIncludingTrailingWhitespace);
}

} // namespace pet

// ── 原 main.cpp ──
// guagua.exe 入口：解析 --pipe/--config → App::run。
// 参数（账本 #10）：宿主 spawn 下发 --pipe <管道名> --config <配置路径>；
// 无 --pipe = 开发预览降级模式（【开发专用】直接建窗显示，Esc 退出；
// 正式链路一律由 pet-window.cjs spawn 下发 --pipe，本分支不参与宿主协议）。
// 入口用 WinMain + GetCommandLineW 宽字符解析（-mwindows 下 wmain 不可用；配置路径含中文时保真）。
//（原 include 区已统一至文件顶部）

int WINAPI WinMain(HINSTANCE hInst, HINSTANCE, LPSTR, int) {
  int argc = 0;
  LPWSTR* argv = CommandLineToArgvW(GetCommandLineW(), &argc);
  pet::App::Options opt;
  opt.hinst = hInst;
  if (argv) {
    for (int i = 1; i < argc; ++i) {
      const std::wstring a = argv[i];
      auto next = [&](std::wstring& dst) {
        if (i + 1 < argc) dst = argv[++i];
      };
      if (a == L"--pipe") next(opt.pipeName);
      else if (a == L"--config") next(opt.configPath);
    }
    LocalFree(argv);
  }
  return pet::App{}.run(opt);
}
