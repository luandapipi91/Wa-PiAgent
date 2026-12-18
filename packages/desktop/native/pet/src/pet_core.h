// pet_core.h — 合并重构产物（纯机械合并）：原 rand_util.h + pet_state.h 原样保序拼接，
// 仅去重 include、guard 改名 PET_CORE_H；代码与注释逻辑零改动。
#ifndef PET_CORE_H
#define PET_CORE_H

// ── 原 rand_util.h ──
// rand_util.h — 随机/数学小工具层：对照 pet.html L164-170 小工具逐行移植
// pet.html 用 Math.random()；C++ 侧所有随机走可注入的 pet::Rng（测试传固定序列保证可复现）

#include <cmath>
#include <cstddef>
#include <random>
#include <vector>

namespace pet {

// 随机源接口：语义 = Math.random()（∈ [0,1)）
struct Rng {
  virtual ~Rng() = default;
  virtual double uniform01() = 0;
};

// 生产随机源：mt19937 + [0,1) 均匀分布（测试注入 SeqRng 固定序列）
class Mt19937Rng final : public Rng {
public:
  explicit Mt19937Rng(unsigned seed) : gen_(seed), dist_(0.0, 1.0) {}
  double uniform01() override { return dist_(gen_); }
private:
  std::mt19937 gen_;
  std::uniform_real_distribution<double> dist_;
};

// L164: clamp(v, lo, hi) = Math.max(lo, Math.min(hi, v))
inline double clamp(double v, double lo, double hi) {
  return std::max(lo, std::min(hi, v));
}

// L165: rand(a, b) = a + Math.random() * (b - a)
inline double rand(Rng& rng, double a, double b) {
  return a + rng.uniform01() * (b - a);
}

// L166: randi(a, b) = Math.floor(rand(a, b + 1)) —— py: random.randint 含端点
inline int randi(Rng& rng, int a, int b) {
  return static_cast<int>(std::floor(rand(rng, static_cast<double>(a),
                                             static_cast<double>(b) + 1.0)));
}

// L167: pick(arr) = arr[Math.floor(Math.random() * arr.length)]（前置：uniform01 ∈ [0,1)）
template <typename T>
inline const T& pick(Rng& rng, const std::vector<T>& arr) {
  return arr[static_cast<std::size_t>(rng.uniform01() *
                                      static_cast<double>(arr.size()))];
}

// L169: f1(v) = (Math.round(v*10)/10).toString() 的数值部分（字符串化属渲染层任务）
inline double round1(double v) { return std::round(v * 10.0) / 10.0; }

// L170: f2(v) = (Math.round(v*100)/100).toString() 的数值部分
inline double round2(double v) { return std::round(v * 100.0) / 100.0; }

} // namespace pet

// ── 原 pet_state.h ──
// pet_state.h — 状态机层：待机与睡眠链（idle/sleepy/sleep/wake/startle）
// 行为逐行移植 pet.html 的 st 对象（L380-407）与 tickCore（L657-1036），
// 数值/概率/阈值/文案逐字保留；注释行号 = pet.html 行号。
// 坐标域：fx/fy 与 TickInput.cursorInWin 同域（窗口内 DIP）。pet.html 中 gp 与 fx
// 均为屏幕坐标，相关公式（凑脸/睡眠凑近/gaze/wakeUp 方向）只依赖差值，坐标系平移不变。

#include <optional>
#include <string>
#include <vector>

#include "src/pet_types.h"

namespace pet {

// ─── 交互入口（账本裁决 #2：TickInput 一次定义齐全，任务 4/5 只消费不改）───

// 本帧点击事件：pet.html 的 pointerdown（L1235-1248）与 pointerup「点一下」（L1300-1305）
// 在 C++ 侧聚合为一帧事件。LeftBelly = 左键点击命中蛙体（命中测试由 app 层完成）。
enum class ClickKind { None, LeftBelly, Right };

struct TickInput {
  Vec2 cursorInWin{};      // 光标（窗口内 DIP 坐标，与 fx/fy 同域）
  double winXVelocity = 0; // 窗口水平速度 winX-lastWx（px/帧；拖动任务消费；首帧 app 层传 0）
  bool menuOpen = false;   // 右键菜单展开中（L739-740：抑制自发调度）
  Rect homeRect{};         // 归属屏 DIP Rect（自发动作 hop/specials 消费）
  Rect virtRect{};         // 虚拟桌面并集 DIP Rect（拖动中 fx/fy clamp 域，账本裁定：
                           //   基准 L1260 拖动用 virt 并集，自发跳用归属屏 home，两域并存）
  ClickKind click = ClickKind::None; // 本帧点击事件
};

// ─── 结构性子对象（字段一次性建全，避免后续任务改头文件）───

// 粒子元素：pet.html hearts(L394)/notes(L843-847)/drops(L584-586) 的字段超集
struct Particle {
  double x = 0, y = 0, vx = 0, vy = 0;
  int life = 0;
  int size = 13;           // notes 专用（L845）
  std::string ch, col;     // notes 专用
};

// 吹泡泡（st.bub L395；blow 任务消费）
struct Bubble { double x = 0, y = 0; int t = 0; };

// 猎物（st.fly L404；hunt 任务消费）
struct Fly { double x = 0, y = 0, tx = 0, ty = 0; int wt = 0; bool flee = false; };

// 舌头（st.tongue L404；hunt 任务消费）
struct Tongue { std::string phase; double t = 0; double tx = 0, ty = 0; };

// 拎起抓取点（L1241 st.grab = [gp.x, gp.y, winX, winY]；拖动任务消费）
struct GrabPoint { double gx = 0, gy = 0, wx = 0, wy = 0; };

// ─── 状态对象：1:1 对照 pet.html st（L380-407），字段名与顺序逐行对应 ───
struct PetState {
  double k = 1.0;          // 几何缩放因子 K（pet.html 全局 K，L384；app 层随缩放写入）

  std::string state = "idle";                     // L380
  int ticks = 0, dur = 60;
  double fx = 0, fy = 0;                          // 青蛙脚底锚点
  double x0 = 0, y0 = 0, x1 = 0, y1 = 0, jh = 70; // L381 hop 参数（溜达任务消费）
  std::optional<std::string> hop_intent;          // L382
  std::optional<Vec2> hop_home;                   // L383 出游跳起跳点
  int facing = 1;                                 // L384
  double sw = 1, sh = 1;                          // 挤压拉伸（渲染任务消费）
  double bob = 0, jx = 0, ck = 1;                 // L385
  std::string eyes = "open", mouth = "smile";     // L386
  int blink_in = 60, blink_left = 0;              // L392 眨眼
  std::string bubble_text;                        // L393（JS null ↔ 空串）
  int bubble_left = 0;
  std::vector<Particle> hearts, notes, drops;     // L394
  std::optional<Bubble> bub;                      // L395
  bool wander = true;                             // L396
  std::optional<GrabPoint> grab;                  // L397 拖动任务消费
  bool moved = false;
  double pogx = 2, pogy = 2;                      // L399 瞳孔偏移
  int startle_cd = 0;
  int mouse_idle_t = 0;                           // L400 鼠标静止帧数
  std::optional<Vec2> last_gp;
  double dgx = 0, dgy = 0;                        // L401 startle 位移能量
  int total = 0;                                  // L402 全局帧计数
  int last_sing = -99999, last_hunt = -99999;     // 冷却帧（specials 任务消费）
  int last_curious = -99999, last_yawn = -99999;
  std::vector<std::string> last_events;           // L403
  bool hunt_miss = false;
  int awake_t = 0, sleep_after = 0, sleep_t = 0, sleep_dur = 0;  // L405 睡眠链
  std::optional<Fly> fly;                         // L404
  std::optional<Tongue> tongue;
  double swing = 0;                               // L406 拎起摆动（拖动任务消费）
  int shake = 0;
  bool will_dizzy = false;
  double tickle_e = 0;                            // L407 挠痒痒（tickle 任务消费）
  std::optional<double> prev_cx;
  int prev_dir = 0, tickle_cd = 0;
  int next_hop_t = 350, next_special_t = 1250;    // L407 双轨自发调度（溜达任务消费）
  int air = 13;

  // 出参信号（账本裁决 #2）：左键点一下 → 唤回主窗（L1301-1302 host.showMain）。
  // 置位后由消费方（app 层）读取并清除。
  bool requestShowMain = false;
  // 出参信号：finishDrag 落盘（L1298 saveConfig，拖到哪记到哪）。
  // 置位后由消费方（app 层）读取并清除。
  bool requestSaveConfig = false;
};

// ─── API ───

// 启动段初始化（L1502-1503）：sleep_after/sleep_dur 随机；其余默认值由字段默认值承担
void initState(PetState& st, Rng& rng);

// 主步进：1:1 对照 tickCore（L657-1036）。
// 已实现：idle/sleepy/sleep/wake/startle（任务 3）、hop/drag/land/dizzy（任务 4）、
// happy/croak/yawn/look/blep/blow/celebrate + 双轨调度（任务 5）。
// 未实现分支（laugh/sing/hunt/tickle/watchyou 等）走 default → toIdle 兜底（L1026），由后续任务补齐。
void tickCore(PetState& st, const TickInput& in, Rng& rng);

// 外部动作兜底（L419-422）：sleepy/sleep/wake 三态中任意外部动作 → 回 idle 并 markAwake
void ensureAwake(PetState& st, Rng& rng);

// 重置清醒计时（L414-418）
void markAwake(PetState& st, Rng& rng);

// 回 idle（L423-426；hop 落地/状态结束等共用）
void toIdle(PetState& st, Rng& rng);

// 目光跟随（L617-651）。eyes 传本帧局部表情（L1034 updateGaze(eyes)）；
// 本任务实现默认分支（发呆跟随 + 鼠标静止 (0,2)），hunt/watchyou/look/blep 分支随对应任务补齐
void updateGaze(PetState& st, const std::string& eyes, const Vec2& cursor);

// 窗口内坐标锚点（applyGeometry L192-194，实现 pet_state.cpp）：AX = 130K；AY = 129K + 54K。
// 任务 6 frog_model 变换管线复用（不再另造取整口径）
double axOf(const PetState& st);
double ayOf(const PetState& st);

// ─── 位移链 API（任务 4）───

// 出游跳（L431-455）。home = 归属屏 DIP Rect（app 层按 screenAt(st.fx) 语义由 TickInput.homeRect
// 提供，纯逻辑不碰 Win32）。tx/ty 缺省（null）= 自发跳：横向随机 ±randi(180,460)、
// 纵向随机 yLo..yHi；returning=true 为回跳段（不再记录 hop_home，防 A→B→A 循环）；
// intent 写入 hop_intent（specials 消费）。
void startHop(PetState& st, Rng& rng, const Rect& home,
              std::optional<double> tx = std::nullopt,
              std::optional<std::string> intent = std::nullopt,
              bool returning = false,
              std::optional<double> ty = std::nullopt);

// 「跳回」目标（L456-464）：挂起回跳且已偏离 >2 → 返回起跳点 {x,y}（并清挂起），否则 nullopt
std::optional<Vec2> hopTargetIfReturn(PetState& st);

// 指针按下左键非睡眠路径（L1240-1243）：记录 grab=[gp.x,gp.y,winX,winY]、丢弃挂起跳回、
// moved=false。睡眠/困倦按下（L1239 wakeUp）已由 tickCore 的 click 事件承担，此处直接 return。
void beginGrab(PetState& st, double gpX, double gpY, double winX, double winY);

// 指针移动（L1249-1270 pointermove）：moved 判定（|dx|+|dy|>6 → 进 drag 态）；drag 中更新
// fx = wx0+dx+WIN_MAX_W/2、fy = wy0+dy+WIN_MAX_H/2（屏幕 DIP 域），clamp 虚拟桌面并集 virt
// （账本裁定：基准 L1260 拖动 clamp 用 virt 多屏并集；自发跳才是归属屏 home，L441）。
// 窗口实际移动（setWinPos）由 app 层完成。gp/winX/winY 与基准同为屏幕域，仅依赖差值。
void updateDrag(PetState& st, const Vec2& gp, double winX, double winY, const Rect& virt);

// 指针松开/取消（L1272-1281 pointerup / L1289-1292 pointercancel）：drag 态 → finishDrag；
// grab 清空。「点一下」的 showMain/startHappy 已由 tickCore 的 click 事件近似（任务 3；
// app 层约定 moved 后松开不置 LeftBelly）。
void releaseGrab(PetState& st, Rng& rng);

// 松手落地（L1294-1299 finishDrag）：will_dizzy → dizzy(dur 40) 否则 land(dur 5)；
// markAwake + 置 requestSaveConfig（app 层落盘）。
void finishDrag(PetState& st, Rng& rng);

// ─── 表演链 API（任务 5）───

// SPECIALS 权重表条目：基准全表（L162-163）逐字保留 10 项；enabled=false 的项
// 本版不参与抽取（动作未实现），后续版本补动作时置 true 零成本启用。
struct SpecialEntry { const char* name; int weight; bool enabled; };
inline constexpr SpecialEntry kSpecialsTable[] = {
    {"croak", 12, true},  {"yawn", 5, true},    {"look", 10, true},
    {"puff", 8, false},   {"blep", 8, true},    {"blow", 6, true},
    {"sneeze", 5, false}, {"sing", 6, false},   {"hunt", 8, false},
    {"curious", 6, false},
};

// L464-467：呱呱叫（气泡池 pick，32 帧）
void startCroak(PetState& st, Rng& rng);
// L468-471：点一下开心跳（dur 18，随机朝向）
void startHappy(PetState& st, Rng& rng);
// L483-486：打哈欠（last_yawn 冷却戳 + "哈~呜——" 40 帧）
void startYawn(PetState& st, Rng& rng);
// L487-490：张望（0.4 概率 "嗯？" 25 帧）
void startLook(PetState& st, Rng& rng);
// L492：吐舌头
void startBlep(PetState& st, Rng& rng);
// L493-496：吹泡泡（bub 初始 {t:0, x:AX+1.0K, y:AY-60.0K}）
void startBlow(PetState& st, Rng& rng);
// L502-507：睡觉（菜单入口；hop/drag 态请求被忽略；sleepy 满帧转睡同用此函数）
void startSleep(PetState& st, Rng& rng);
// L533-535：任务完成「只冒气泡」（startRandomCelebrate：say(pick(DONE_LINES),70)，
// 不改状态不做动作——基线注释「动作会带动位移/状态变化打扰用户」；终审 I-3：
// 宿主 celebrate 走本函数）
void startRandomCelebrate(PetState& st, Rng& rng);
// L508-511：celebrate 动画态（基线无触发点，保留给菜单/未来入口；终审 I-3）
void startCelebrate(PetState& st, Rng& rng);

// L559-576：特殊动作抽取（防重复 + 独立冷却）。enabled=false 项不参与抽取；
// sing/hunt/curious/yawn 冷却条件随基线保留（未来启用零成本）。无候选 → nullopt。
std::optional<std::string> pickSpecial(const PetState& st, Rng& rng);

// L550-555 dispatch：动作名 → 触发函数；未启用动作落空（基线 (m[a] || (() => {}))()）
void dispatch(PetState& st, Rng& rng, const std::string& action);

// L527-531 + L536：动作执行入口（菜单点击共用）："hop" → hopNow（drag 态不跳）、
// "sleep" → startSleep、其余 → dispatch。home = 归属屏（startHop 契约同位移链）。
void runAction(PetState& st, Rng& rng, const std::string& action, const Rect& home);

} // namespace pet

// ── 原 dpi_util.h（合并调整：test_dpi_util 断言依赖其纯函数，pet_tests 不编译 app_platform.cpp，
// 故按 header-only 纯逻辑层并入 pet_core.h 而非 app_platform.cpp；app TU 经本头获得同一内容）──
// dpi_util.h — DPI 换算纯函数层（不碰 Win32）：DIP↔物理像素、jsRound 取整、选屏取 DPI。
// 像素域口径（设计 §5）：内部全程 DIP 逻辑域（复刻 Electron CSS 域），系统 DPI 只在
// Win32 窗口操作 / D2D 渲染两个边界参与换算（按「该点所在屏」的 DPI）。
// 生产端（app 层）用 EnumDisplayMonitors + GetDpiForMonitor 填 ScreenDpi 表注入。



namespace pet {

// ─── 取整（账本裁定 #4）：jsRound(x)=floor(x+0.5) 复刻 JS Math.round ───
// Math.round(-0.5) === -0 → floor(0)=0；llround(-0.5)=-1，二者不同，统一用本口径。
inline double jsRound(double x) { return std::floor(x + 0.5); }
inline int jsRoundI(double x) { return static_cast<int>(std::floor(x + 0.5)); }

// ─── DIP↔物理像素（96 基准，即 100% 缩放）───
inline double dipToPhys(double v, std::uint32_t dpi) { return v * dpi / 96.0; }
inline double physToDip(double v, std::uint32_t dpi) { return v * 96.0 / dpi; }

// ─── 屏幕（DIP 域矩形 + 该屏 DPI）───
struct ScreenDpi {
  Rect dip{};              // 屏幕矩形（DIP 域，对齐 Electron display bounds 口径）
  std::uint32_t dpi = 96;  // 该屏 effective DPI（GetDpiForMonitor MDT_EFFECTIVE_DPI）
};

// 选屏（pet.html screenAt L254-262 逐行移植）：x∈[l,r]（闭区间）命中首块屏；
// 否则取「x 到屏左右边的水平距离最小」的屏（首块屏兜底）。空表 → nullptr。
inline const ScreenDpi* screenAtX(const std::vector<ScreenDpi>& screens, double x) {
  for (const ScreenDpi& g : screens)
    if (x >= g.dip.l && x <= g.dip.r) return &g;
  const ScreenDpi* best = nullptr;
  double bd = 1e18;
  for (const ScreenDpi& g : screens) {
    const double d = std::min(std::fabs(x - g.dip.l), std::fabs(x - g.dip.r));
    if (d < bd) { bd = d; best = &g; }
  }
  return best;
}

// 按「该点所在屏」取 DPI（screenAtX 选屏语义；空表回退 96）
inline std::uint32_t dpiForPoint(const std::vector<ScreenDpi>& screens, const Vec2& pt) {
  const ScreenDpi* s = screenAtX(screens, pt.x);
  return s ? s->dpi : 96;
}

} // namespace pet


#endif // PET_CORE_H
