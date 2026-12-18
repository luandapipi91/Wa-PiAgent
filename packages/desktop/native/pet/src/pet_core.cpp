// pet_core.cpp — 合并重构产物（纯机械合并）：原 pet_state.cpp 原样保序拼接，
// 仅 include 指向新头 pet_core.h；代码与注释逻辑零改动。

// ── 原 pet_state.cpp ──
// pet_state.cpp — 状态机实现：待机/睡眠链（任务 3）+ 位移链 hop/hop_home/land/drag/dizzy（任务 4）
//               + 表演链 croak/yawn/look/blep/blow/happy/celebrate + 双轨调度（任务 5）
// 对照 pet.html 逐行移植（注释行号 = pet.html 行号）
#include "src/pet_core.h"

#include <cmath>
#include <cstring>
#include <utility>
#include <algorithm>

namespace pet {
namespace {

// 帧常量（与 pet.html 内联数值逐字一致）
constexpr int kStartleDur = 18;   // L710/L590：startle 时长
constexpr int kStartleCd = 220;   // L712：凑脸吓跳冷却
constexpr int kSleepyDur = 45;    // L743：sleepy 时长
constexpr int kWakeDur = 40;      // L593：wake 时长
constexpr int kHappyDur = 18;     // L470：happy 时长
constexpr int kBlinkFrames = 4;   // L702：闭眼帧数
constexpr int kDizzyDur = 40;     // L1295：甩晕时长（finishDrag）
constexpr int kLandDur = 5;       // L1296：落地缓冲时长（finishDrag）
constexpr double kPi = 3.141592653589793;  // JS Math.PI（L770 hop 抛物线）

// 表演链时长（简报④逐字；pet.html 动作触发段）
constexpr int kCroakDur = 34;     // L465：croak
constexpr int kYawnDur = 42;      // L484：yawn
constexpr int kLookDur = 55;      // L488：look
constexpr int kBlepDur = 50;      // L492：blep
constexpr int kBlowDur = 56;      // L494：blow
constexpr int kCelebrateDur = 72; // L509：celebrate

// 特技独立冷却（L156-157）
constexpr int kSingCooldown = 1500;
constexpr int kHuntCooldown = 1250;
constexpr int kCuriousCooldown = 2250;
constexpr int kYawnCooldown = 4500;

// L464-467 croak 气泡池 / L514-525 DONE_LINES 十句 / L1015 庆祝音符字符池 / L546 字号池
const std::vector<std::string> kCroakLines = {"呱呱！", "呱~呱~", "呱呱呱!!"};
const std::vector<std::string> kDoneLines = {
    "呱呱呱~任务搞定啦！", "呱！又干掉一个任务~", "呱呱~你真棒！", "呱~辛苦啦，歇会儿呗",
    "呱呱呱！！太厉害了！", "呱~这波稳了！", "呱呱~干得漂亮！", "呱~下一个是谁？",
    "呱呱！收工咯~", "呱~本呱看好你哦！",
};
const std::vector<std::string> kCelebrateNoteChs = {"♪", "♫"};
const std::vector<int> kParticleSizes = {13, 16, 19};

void say(PetState& st, const std::string& text, int left) {  // L426-427
  st.bubble_text = text;
  st.bubble_left = left;
}

// L743-744：困了
void startSleepy(PetState& st) {
  st.state = "sleepy";
  st.ticks = 0;
  st.dur = kSleepyDur;
  say(st, "呼...困了...", 45);
}

// L985-989：入睡（sleepy 满帧转睡同用公开版 startSleep，见下方表演链段）

// L468-471：点一下开心跳（任务 5 转正为公开 API，见下方表演链段）

// L542-548 spawnHeart：窗口内坐标 hearts 粒子（属性求值顺序 = 基线对象字面量序）
void spawnHeart(PetState& st, Rng& rng) {
  Particle h;
  h.x = axOf(st) + rand(rng, -45.0, 45.0) * st.k;
  h.y = ayOf(st) - 120.0 * st.k + rand(rng, -10.0, 10.0) * st.k;
  h.vy = -1.4 - rng.uniform01() * 0.8;
  h.life = 24;
  h.size = pick(rng, kParticleSizes);
  h.ch = "♥";
  h.col = "#ff5f7a";
  st.hearts.push_back(h);
}

// L577-595：睡眠链唤醒。startled=true 吓醒（光标凑近/点击），false 自然醒。
// cursor 与 fx 同域（pet.html 中 gp 与 fx 均为屏幕坐标，仅比较差值）。
void wakeUp(PetState& st, bool startled, const Vec2& cursor, Rng& rng) {
  if (st.state == "sleepy" || st.state == "sleep") {          // L578
    // applyGeometry（L194/L199）：AX = WIN_W/2 = 130K；AY = WIN_H/2 + FROG_CENTER_DY*K = 183K
    const double ax = 130.0 * st.k;
    const double ay = 129.0 * st.k + kFrogCenterDy * st.k;
    const double nx = ax + st.dgx + st.jx + 6.0 * st.k;       // L579
    const double ny = ay + st.bob + st.dgy - 73.0 * st.k;     // L580
    for (int i = 0; i < 5; i++) {                             // L581-586
      const double a = rand(rng, 0.0, 6.283), sp = rand(rng, 1.2, 2.6) * st.k;
      Particle d;
      d.x = nx;
      d.y = ny;
      d.vx = std::cos(a) * sp;
      d.vy = std::sin(a) * sp;
      d.life = 16;
      st.drops.push_back(d);
    }
  }
  markAwake(st, rng);                                         // L588
  st.sleep_t = 0;                                             // L589
  if (startled) {                                             // L590-592
    st.state = "startle";
    st.ticks = 0;
    st.dur = kStartleDur;
    st.dgx = cursor.x <= st.fx ? 10.0 * st.k : -10.0 * st.k;
    st.dgy = 4.0 * st.k;
    say(st, "吓醒啦！！", 30);
  } else {
    st.state = "wake";
    st.ticks = 0;
    st.dur = kWakeDur;
    say(st, "哈~睡饱啦", 35);
  }
}

} // namespace

// 窗口内坐标锚点（applyGeometry L192-194）：AX = round(130K)；AY = round(129K + 54K)
//（与 wakeUp L579-580 同式）。原匿名命名空间定义，任务 6 起导出（pet_state.h 声明），frog_model 变换管线复用
double axOf(const PetState& st) { return 130.0 * st.k; }
double ayOf(const PetState& st) { return 129.0 * st.k + kFrogCenterDy * st.k; }

// L1502-1503：启动段（初始位置逻辑属 app 层任务）
void initState(PetState& st, Rng& rng) {
  st.sleep_after = randi(rng, kSleepAfterMin, kSleepAfterMax);
  st.sleep_dur = randi(rng, kSleepDurMin, kSleepDurMax);
}

// L414-418
void markAwake(PetState& st, Rng& rng) {
  st.awake_t = 0;
  st.sleep_after = randi(rng, kSleepAfterMin, kSleepAfterMax);
  st.next_hop_t = std::max(st.next_hop_t, st.total + 200);
  st.next_special_t = std::max(st.next_special_t, st.total + 600);
}

// L419-422
void ensureAwake(PetState& st, Rng& rng) {
  if (st.state == "sleepy" || st.state == "sleep" || st.state == "wake") toIdle(st, rng);
  markAwake(st, rng);
}

// L423-426
void toIdle(PetState& st, Rng& rng) {
  st.state = "idle";
  st.ticks = 0;
  st.dur = randi(rng, 60, 170);
  st.dgx = 0;
  st.dgy = 0;
  st.jx = 0;
  st.ck = 1;
  st.bub.reset();
}

// ─── 位移链（任务 4）───

// L430-454：出游跳/回跳
void startHop(PetState& st, Rng& rng, const Rect& home,
              std::optional<double> tx, std::optional<std::string> intent,
              bool returning, std::optional<double> ty) {
  // L433 出游跳一律记录起跳点（跳出去必须跳回来；回跳段 returning=true 不再记录，
  // 防 A→B→A→B 往返死循环）
  if (!returning && !st.hop_home.has_value()) st.hop_home = Vec2{st.fx, st.fy};
  // L434-436 归属屏 = 宠物当前所在的屏幕（用户拖到哪块屏就归哪块）；app 层按
  // screenAt(st.fx) 语义提供 homeRect，自发动作只能在归属屏内活动。
  double x1v = 0.0;
  if (!tx.has_value()) {                                      // L437-440
    const int dist = randi(rng, 180, 460) * (rng.uniform01() < 0.5 ? -1 : 1);  // L438
    x1v = st.fx + dist;                                       // L439
  } else {
    x1v = *tx;
  }
  const double x1 = clamp(x1v, home.l + kPetEdgeMargin, home.r - kPetEdgeMargin);  // L441
  // L442 落点纵向也要能到上下边：按「头顶不出屏顶、脚底不出屏底」算
  const int yLo = static_cast<int>(std::llround(home.t + 80.0 * st.k));   // L443
  const int yHi = static_cast<int>(std::llround(home.b - 54.0 * st.k));   // L444
  int y1 = 0;
  if (ty.has_value()) {                                       // L446 回跳段必须落回原点
    y1 = static_cast<int>(clamp(static_cast<double>(std::llround(*ty)),
                                static_cast<double>(yLo), static_cast<double>(yHi)));
  } else {
    y1 = randi(rng, std::max(yLo, std::min(yLo, yHi)),        // L447
                    std::max(yLo, yHi));
  }
  const double dist = std::hypot(x1 - st.fx, y1 - st.fy);     // L448
  const int air = static_cast<int>(std::llround(clamp(dist / 28.0, 13.0, 60.0)));  // L449
  st.x0 = st.fx; st.y0 = st.fy; st.x1 = x1;                   // L450
  st.y1 = static_cast<double>(y1);
  st.air = air;
  st.jh = randi(rng, 55, 90) * (1.0 + std::min(dist / 2000.0, 0.8));  // L451
  st.facing = x1 >= st.fx ? 1 : -1;                           // L452
  st.state = "hop";                                           // L453
  st.ticks = 0;
  st.hop_intent = intent;
}

// L456-464：「跳回」目标
std::optional<Vec2> hopTargetIfReturn(PetState& st) {
  if (st.hop_home.has_value()) {                              // L457
    const Vec2 h = *st.hop_home;                              // L458
    st.hop_home.reset();                                      // L459
    if (std::hypot(st.fx - h.x, st.fy - h.y) > 2.0) return h; // L460
  }
  return std::nullopt;                                        // L462
}

// L1240-1243：pointerdown 左键路径。基线睡眠分支是 wakeUp(true) 后 return 不建 grab；
// 终审 I-1 裁定：睡眠/困倦态也建立 grab（点击吓醒后用户能继续拖），吓醒本身由
// app 层在 LDown 置 LeftBelly、tickCore click 分支承担（L1239）
void beginGrab(PetState& st, double gpX, double gpY, double winX, double winY) {
  st.grab = GrabPoint{gpX, gpY, winX, winY};                  // L1241
  st.hop_home.reset();   // L1242 用户上手拖动即接管位置：丢弃挂起的跳回
  st.moved = false;                                           // L1243
}

// L1248-1268：pointermove
void updateDrag(PetState& st, const Vec2& gp, double winX, double winY, const Rect& virt) {
  if (!st.grab.has_value()) return;                           // L1249
  const GrabPoint g = *st.grab;                               // L1250
  const double dx = gp.x - g.gx, dy = gp.y - g.gy;            // L1251
  if (!st.moved && std::abs(dx) + std::abs(dy) > 6.0) {       // L1252
    st.moved = true;                                          // L1253
    st.state = "drag";                                        // L1254
    st.ticks = 0;                                             // L1255
    st.fly.reset(); st.tongue.reset(); st.bub.reset();        // L1256
    st.hop_intent.reset();
    st.dgx = 0; st.dgy = 0;                                   // L1257
  }
  if (st.moved && st.state == "drag") {                       // L1259
    // L1260：基准拖动 clamp 用 virt（多屏并集，账本裁定 #5）；自发跳才是归属屏 home（L441）
    const double fx = clamp(g.wx + dx + kWinMaxW / 2.0,
                            virt.l + kPetEdgeMargin, virt.r - kPetEdgeMargin);
    // L1261-1262 fy 是「青蛙中心」：窗口中心与它重合，frogFyRange（L301-306）用窗口半高反推；
    // 基准 frogFyRange（L301-306）用 virt 域
    const double fyMin = virt.t + std::round(80.0 * st.k);    // L304
    const double fyMax = virt.b - std::round(54.0 * st.k);    // L305
    const double fy = clamp(g.wy + dy + kWinMaxH / 2.0, fyMin, fyMax);  // L1263
    st.fx = fx; st.fy = fy;                                   // L1264
    // winPosFor/setWinPos（L1265-1266）属 app 层：窗口实际移动由 OS/app 完成
  }
}

// L1294-1299：松手落地
void finishDrag(PetState& st, Rng& rng) {
  if (st.will_dizzy) {                                        // L1295
    st.state = "dizzy";
    st.ticks = 0;
    st.dur = kDizzyDur;
    st.shake = 0;
    st.will_dizzy = false;
  } else {
    st.state = "land";                                        // L1296
    st.ticks = 0;
    st.dur = kLandDur;
  }
  markAwake(st, rng);                                         // L1297
  st.requestSaveConfig = true;  // L1298 saveConfig：拖到哪记到哪 → app 层落盘标志位
}

// L1270-1280（pointerup）/ L1289-1292（pointercancel 同构）
void releaseGrab(PetState& st, Rng& rng) {
  if (st.state == "drag") finishDrag(st, rng);                // L1272/L1290
  // 「点一下」showMain/startHappy（L1276-1277）已由 tickCore 的 click 事件近似（任务 3；
  // app 层约定 moved 后松开不置 LeftBelly）
  st.grab.reset();                                            // L1279/L1291
}

// ─── 表演链（任务 5）───

// L464-467：呱呱叫
void startCroak(PetState& st, Rng& rng) {
  st.state = "croak";
  st.ticks = 0;
  st.dur = kCroakDur;
  say(st, pick(rng, kCroakLines), 32);
}

// L468-471：点一下开心跳
void startHappy(PetState& st, Rng& rng) {
  st.state = "happy";
  st.ticks = 0;
  st.dur = kHappyDur;
  st.facing = rng.uniform01() < 0.5 ? -1 : 1;
}

// L483-486：打哈欠
void startYawn(PetState& st, Rng& rng) {
  st.state = "yawn";
  st.ticks = 0;
  st.dur = kYawnDur;
  st.last_yawn = st.total;
  say(st, "哈~呜——", 40);
}

// L487-490：张望
void startLook(PetState& st, Rng& rng) {
  st.state = "look";
  st.ticks = 0;
  st.dur = kLookDur;
  if (rng.uniform01() < 0.4) say(st, "嗯？", 25);
}

// L492：吐舌头
void startBlep(PetState& st, Rng& rng) {
  st.state = "blep";
  st.ticks = 0;
  st.dur = kBlepDur;
}

// L493-496：吹泡泡
void startBlow(PetState& st, Rng& rng) {
  st.state = "blow";
  st.ticks = 0;
  st.dur = kBlowDur;
  st.bub = Bubble{axOf(st) + 1.0 * st.k, ayOf(st) - 60.0 * st.k, 0};   // L495
}

// L502-507：睡觉（菜单入口；sleepy 满帧转睡同用此函数，sleepy ∉ {hop,drag} 行为不变）
void startSleep(PetState& st, Rng& rng) {
  if (st.state == "hop" || st.state == "drag") return;   // L503
  st.state = "sleep";                                    // L504-506
  st.ticks = 0;
  st.sleep_t = 0;
  st.sleep_dur = randi(rng, kSleepDurMin, kSleepDurMax);
  say(st, "Z z z", 80);                                  // L507
}

// L533-535：任务完成「只冒气泡」（基线 startRandomCelebrate：say(pick(DONE_LINES),70)，
// 不改状态不做动作——基线注释「动作会带动位移/状态变化打扰用户」是刻意 UX 决定；
// 终审 I-3：宿主/管道 celebrate 走本函数）
void startRandomCelebrate(PetState& st, Rng& rng) {
  say(st, pick(rng, kDoneLines), 70);                      // L534
}

// L508-511：celebrate 动画态（基线 L1005 无触发点，保留给未来真正想用动画的入口；
// 终审 I-3：管道 celebrate 不再走这里）
void startCelebrate(PetState& st, Rng& rng) {
  st.state = "celebrate";
  st.ticks = 0;
  st.dur = kCelebrateDur;
  say(st, pick(rng, kDoneLines), 70);
}

// L559-576：特殊动作抽取（防重复 + 独立冷却）
std::optional<std::string> pickSpecial(const PetState& st, Rng& rng) {
  const auto isRecent = [&st](const char* a) {           // L560 recent = Set(last_events)
    return std::find(st.last_events.begin(), st.last_events.end(), a) != st.last_events.end();
  };
  std::vector<std::pair<const char*, int>> cands;
  int sum = 0;
  for (const SpecialEntry& e : kSpecialsTable) {
    if (!e.enabled) continue;                            // 本版启用子集闸门（未启用保留数据）
    if (isRecent(e.name)) continue;                      // L563
    if (std::strcmp(e.name, "sing") == 0 &&
        st.total - st.last_sing < kSingCooldown) continue;                    // L564
    if (std::strcmp(e.name, "hunt") == 0 &&
        (st.total - st.last_hunt < kHuntCooldown || st.fly.has_value())) continue; // L565
    if (std::strcmp(e.name, "curious") == 0 &&
        (st.total - st.last_curious < kCuriousCooldown || !st.wander)) continue;   // L566
    if (std::strcmp(e.name, "yawn") == 0 &&
        st.total - st.last_yawn < kYawnCooldown) continue;                    // L567
    cands.push_back({e.name, e.weight});                 // L568
    sum += e.weight;
  }
  if (cands.empty()) return std::nullopt;                // L571
  double r = rng.uniform01() * sum;                      // L572
  for (const auto& c : cands) {                          // L573-575
    r -= c.second;
    if (r <= 0) return std::string(c.first);
  }
  return std::string(cands.back().first);                // L576
}

// L550-555 dispatch：动作名 → 触发函数；本版未启用的动作落空（基线 (m[a] || (() => {}))()）
void dispatch(PetState& st, Rng& rng, const std::string& action) {
  if (action == "croak") startCroak(st, rng);            // L551
  else if (action == "yawn") startYawn(st, rng);         // L553
  else if (action == "look") startLook(st, rng);
  else if (action == "blep") startBlep(st, rng);         // L554
  else if (action == "blow") startBlow(st, rng);
  else if (action == "celebrate") startCelebrate(st, rng); // L555
  // sing/hunt/puff/sneeze/curious 未启用：no-op
}

// L527-531 + L536：动作执行入口（菜单点击共用）
void runAction(PetState& st, Rng& rng, const std::string& action, const Rect& home) {
  if (action == "hop") {                                 // L530
    if (st.state != "drag") startHop(st, rng, home);     // L536 hopNow
  } else if (action == "sleep") {                        // L531
    startSleep(st, rng);
  } else {
    dispatch(st, rng, action);                           // L532
  }
}

// L617-651
void updateGaze(PetState& st, const std::string& eyes, const Vec2& cursor) {
  if (eyes != "open" && eyes != "wide") return;               // L618
  const double ox = st.fx, oy = st.fy - 113.0 * st.k;         // L619
  double tgx = 0.0, tgy = 0.0;
  bool hasTarget = false;
  // L620-637 hunt_watch/tongue、watchyou、look、blep 分支。look/blep 可达（特技权重启用 +
  // 菜单项，终审 I-4 已补齐，公式逐字）；hunt_watch/tongue/watchyou 仍不可达
  //（hunt/curious 未移植），随后续任务补齐（公式以本行号为锚）。
  if (!hasTarget && st.state == "look") {                     // L631-634
    tgx = 9.0 * std::sin(st.ticks * 0.22);
    tgy = 2.0 + 1.5 * std::sin(st.ticks * 0.13);
    hasTarget = true;
  } else if (!hasTarget && st.state == "blep") {              // L635-637
    tgx = st.facing;
    tgy = 6.0;
    hasTarget = true;
  }
  if (!hasTarget) {                                           // L639-646 默认分支
    if (st.mouse_idle_t >= kGazeIdleTicks) {                  // L640-641
      tgx = 0.0;
      tgy = 2.0;
    } else {
      const double dxm = cursor.x - ox, dym = cursor.y - oy;
      const double d = std::hypot(dxm, dym);
      const double kk = clamp((d - 140.0 * st.k) / (260.0 * st.k), 0.0, 1.0);  // L643
      const double ux = d > 0.001 ? dxm / d : 0.0;
      const double uy = d > 0.001 ? dym / d : 0.0;
      tgx = ux * 10.0 * kk;                                   // L645
      tgy = 2.0 * (1.0 - kk) + uy * 10.0 * kk;                // L646
    }
  }
  st.pogx += (tgx - st.pogx) * 0.35;                          // L648-649
  st.pogy += (tgy - st.pogy) * 0.35;
}

// L657-1036 tickCore（本任务相关分支）
void tickCore(PetState& st, const TickInput& in, Rng& rng) {
  st.total += 1;                                              // L658
  st.ticks += 1;                                              // L659
  if (st.bubble_left > 0) st.bubble_left -= 1;                // L660

  // 粒子步进 L663-668
  for (auto& h : st.hearts) { h.y += h.vy; h.life -= 1; }
  st.hearts.erase(std::remove_if(st.hearts.begin(), st.hearts.end(),
                                 [](const Particle& p) { return p.life <= 0; }),
                  st.hearts.end());
  for (auto& n : st.notes) { n.x += n.vx; n.y += n.vy; n.life -= 1; }
  st.notes.erase(std::remove_if(st.notes.begin(), st.notes.end(),
                                [](const Particle& p) { return p.life <= 0; }),
                 st.notes.end());
  for (auto& d : st.drops) { d.x += d.vx; d.y += d.vy; d.vy += 0.12; d.life -= 1; }
  st.drops.erase(std::remove_if(st.drops.begin(), st.drops.end(),
                                [](const Particle& p) { return p.life <= 0; }),
                 st.drops.end());

  // 鼠标静止检测 L670-672
  if (!st.last_gp.has_value() ||
      std::hypot(in.cursorInWin.x - st.last_gp->x, in.cursorInWin.y - st.last_gp->y) > 2.0)
    st.mouse_idle_t = 0;
  else
    st.mouse_idle_t += 1;
  st.last_gp = in.cursorInWin;

  // 本帧表情/形变局部量 L675
  std::string eyes = "open", mouth = "smile";
  double sw = 1.0, sh = 1.0, bob = 0.0, jx = 0.0, ck = 1.0;

  // 拎起摆动 / 甩晕能量 L678-689（vx 由 app 层按 winX-lastWx 算好传入）
  const double vx = in.winXVelocity;                          // L679
  if (st.state == "drag") {                                   // L681
    const double tgt = clamp(-vx * 1.4, -38.0, 38.0);         // L682
    st.swing += (tgt - st.swing) * 0.25;                      // L683
    if (std::abs(vx) > 22.0) st.shake += 1;                   // L684
    else st.shake = std::max(0, st.shake - 1);                // L685
    if (st.shake > 10) st.will_dizzy = true;                  // L686
  } else {
    st.swing += (0.0 - st.swing) * 0.2;                       // L688
  }

  // 状态机（pet.html 的 switch 以字符串比较，C++ 用等价 if 链）
  if (st.state == "idle") {                                   // L694
    st.awake_t += 1;                                          // L695
    bob = std::sin(st.ticks * 0.22) * 2.0 * st.k;             // L696
    if (st.blink_left > 0) {                                  // L697-698
      st.blink_left -= 1;
      eyes = "closed";
    } else {
      st.blink_in -= 1;                                       // L700
      if (st.blink_in <= 0) {                                 // L701-702
        st.blink_left = kBlinkFrames;
        st.blink_in = randi(rng, 50, 130);
      }
    }
    // 凑脸 → 吓一跳 L705-713
    if (st.startle_cd > 0) st.startle_cd -= 1;                // L706
    else {
      const double ddx = st.fx - in.cursorInWin.x;
      const double ddy = (st.fy - 95.0 * st.k) - in.cursorInWin.y;   // L708
      const double d = std::hypot(ddx, ddy);
      if (d < 55.0 * st.k) {                                  // L709
        const double dd = d > 0.5 ? d : 1.0;
        markAwake(st, rng);
        st.state = "startle";                                 // L710-712
        st.ticks = 0;
        st.dur = kStartleDur;
        st.dgx = ddx / dd * 10.0 * st.k;
        st.dgy = ddy / dd * 5.0 * st.k;
        say(st, "！？", 16);
        st.startle_cd = kStartleCd;
      }
    }
    // 挠痒痒 L715-736：tickle 任务补齐（tickle_e/prev_cx/prev_dir/tickle_cd 字段已建；
    // 基线在菜单闸门外，勿包进下方 if）
    // 菜单展开期间不做任何自发动作（含溜达与打盹）L738-740
    if (!in.menuOpen) {
      if (st.awake_t > st.sleep_after) {                      // L742-745（严格大于）
        startSleepy(st);
      } else if (st.total >= st.next_hop_t) {                 // L747-750 溜达轨
        if (st.wander) {
          startHop(st, rng, in.homeRect);                     // L748 startHop()：归属屏=当前屏
          st.next_hop_t = st.total + randi(rng, kHopEveryMin, kHopEveryMax);
        } else {
          st.next_hop_t = st.total + 250;                     // L749 关溜达：降频重排
        }
      } else if (st.total >= st.next_special_t) {             // L751-759 特技轨
        const std::optional<std::string> a = pickSpecial(st, rng);
        if (!a.has_value()) {
          st.next_special_t = st.total + 300;                 // L753 无候选：短重排
        } else {
          st.last_events.insert(st.last_events.begin(), *a);  // L755 头插
          if (st.last_events.size() > 3) st.last_events.resize(3);  // slice(0,3)
          st.next_special_t = st.total + randi(rng, kSpecialEveryMin, kSpecialEveryMax); // L756
          dispatch(st, rng, *a);                              // L757
        }
      }
    }
  } else if (st.state == "sleepy") {                          // L981-989
    eyes = "closed";
    bob = std::sin(st.total * 0.10) * 1.2 * st.k;
    if (st.ticks >= st.dur) startSleep(st, rng);
  } else if (st.state == "sleep") {                           // L991-1002
    st.sleep_t += 1;                                          // L992
    eyes = "closed";
    bob = std::sin(st.total * 0.06) * 1.2 * st.k;             // L994
    if (st.sleep_t % 90 == 0) say(st, "Z z z", 80);           // L995
    const bool near = std::abs(in.cursorInWin.x - st.fx) < 80.0 * st.k &&
                      (st.fy - 170.0 * st.k) < in.cursorInWin.y &&
                      in.cursorInWin.y < (st.fy + 15.0 * st.k);       // L996-997
    if (near) wakeUp(st, true, in.cursorInWin, rng);          // L998
    else if (st.sleep_t >= st.sleep_dur) wakeUp(st, false, in.cursorInWin, rng); // L999
  } else if (st.state == "wake") {                            // L1003
    mouth = "big"; sw = 0.98; sh = 1.04;
    if (st.ticks >= st.dur) toIdle(st, rng);
  } else if (st.state == "startle") {                         // L816-821
    eyes = "wide"; mouth = "o"; sw = 1.06; sh = 0.93;
    st.dgx *= 0.82;
    st.dgy *= 0.82;
    if (st.ticks >= st.dur) { st.dgx = 0; st.dgy = 0; toIdle(st, rng); }
  } else if (st.state == "hop") {                             // L764
    const int t_ = st.ticks;
    const int air_ = std::max(st.air, 1);
    if (t_ <= 5) {                                            // L766 蹲伏预备
      sw = 1.12; sh = 0.84;
      st.fx = st.x0; st.fy = st.y0;
    } else if (t_ <= 5 + air_) {                              // L767 空中抛物线
      const double tt = static_cast<double>(t_ - 5) / air_;   // L768
      st.fx = st.x0 + (st.x1 - st.x0) * tt;                   // L769
      st.fy = st.y0 + (st.y1 - st.y0) * tt - st.jh * std::sin(kPi * tt);  // L770
      sw = 0.94; sh = 1.08;                                   // L771
    } else if (t_ <= 5 + air_ + 5) {                          // L773 落地挤压（5 帧）
      sw = 1.10; sh = 0.87;
      st.fx = st.x1; st.fy = st.y1;
    } else {                                                  // L774 结算
      st.fx = st.x1; st.fy = st.y1;                           // L775
      std::optional<std::string> intent = st.hop_intent;      // L776
      st.hop_intent.reset();                                  // L777
      if (!intent.has_value() || *intent != "curious") {      // L779
        const std::optional<Vec2> back = hopTargetIfReturn(st);  // L780
        if (back.has_value()) {
          startHop(st, rng, in.homeRect, back->x, std::nullopt, true, back->y);  // L781 回跳
        } else {
          toIdle(st, rng);                                    // L786
        }
      } else {
        // L783-785：curious → watchyou(dur 100)+话术。curious 未进本版启用子集
        //（kSpecialsTable enabled=false，intent 不可达），兜底 toIdle；watchyou 随 curious 任务补齐
        toIdle(st, rng);
      }
    }
  } else if (st.state == "drag") {                            // L812
    eyes = "wide"; mouth = "o"; sw = 0.97; sh = 1.05;
  } else if (st.state == "land") {                            // L814
    sw = 1.10; sh = 0.86;
    if (st.ticks >= st.dur) toIdle(st, rng);
  } else if (st.state == "dizzy") {                           // L823
    const int t_ = st.ticks;
    eyes = "dizzy"; mouth = "wavy";
    jx = 3.5 * st.k * std::sin(t_ * 0.5) * (1.0 - static_cast<double>(t_) / st.dur);  // L826
    if (t_ >= st.dur) toIdle(st, rng);                        // L827
  } else if (st.state == "happy") {                           // L791-802
    const int t_ = st.ticks;
    if (t_ <= 12) {
      const double tt = t_ / 12.0;
      bob = -48.0 * st.k * std::sin(kPi * tt);                // L794
      if (t_ == 2 || t_ == 5 || t_ == 8) spawnHeart(st, rng); // L795
      eyes = "happy"; mouth = "big"; sw = 0.98; sh = 1.02;    // L796
    } else if (t_ <= 17) {                                    // L797-798
      sw = 1.08; sh = 0.90;
    } else {
      toIdle(st, rng);                                        // L799
    }
  } else if (st.state == "croak") {                           // L803-809
    const double k_ = std::min(st.ticks / static_cast<double>(st.dur), 1.0);
    sw = 1 + 0.07 * std::sin(kPi * k_);                       // L804
    sh = 1 + 0.03 * std::sin(kPi * k_);
    mouth = "o";                                              // L806
    if (st.ticks >= st.dur) toIdle(st, rng);                  // L808
  } else if (st.state == "yawn") {                            // L897-904
    const int t_ = st.ticks;
    mouth = "yawn"; eyes = "closed";                          // L899
    const double k_ = std::min(t_ / static_cast<double>(st.dur), 1.0);
    sw = 1 + 0.05 * std::sin(kPi * k_);                       // L901
    sh = 1 + 0.03 * std::sin(kPi * k_);
    if (t_ >= st.dur) toIdle(st, rng);                        // L903
  } else if (st.state == "look") {                            // L907-911
    eyes = "open";                                            // L908
    if (st.ticks == 27) st.facing *= -1;                      // L909
    if (st.ticks >= st.dur) toIdle(st, rng);                  // L910
  } else if (st.state == "blep") {                            // L926
    eyes = "open";
    if (st.ticks >= st.dur) toIdle(st, rng);
  } else if (st.state == "blow") {                            // L928-944
    mouth = "o"; ck = 1.12;                                   // L930
    if (st.bub.has_value()) {
      Bubble& b = *st.bub;
      b.t += 1;                                               // L932
      b.y -= 0.25 * st.k;                                     // L933
      if (b.t >= 40) {                                        // L934
        for (int i = 0; i < 6; i++) {                         // L935-939
          const double a2 = rand(rng, 0.0, 6.283), sp = rand(rng, 1.5, 3.0) * st.k;
          Particle d;
          d.x = b.x;
          d.y = b.y;
          d.vx = std::cos(a2) * sp;
          d.vy = std::sin(a2) * sp;
          d.life = 18;
          st.drops.push_back(d);
        }
        say(st, "啪！", 14);                                  // L941
        st.bub.reset();                                       // L942
      }
    }
    if (st.ticks >= st.dur) toIdle(st, rng);                  // L943
  } else if (st.state == "celebrate") {                       // L1005-1024
    const int t_ = st.ticks;
    eyes = "happy"; mouth = "big";                            // L1007
    jx = 11.0 * st.k * std::sin(t_ * 0.42);                   // L1008
    if (t_ < st.dur - 18) {                                   // L1009
      bob = -16.0 * st.k * std::abs(std::sin(t_ * 0.5));      // L1010
      if (t_ % 6 == 2) {                                      // L1011
        spawnHeart(st, rng);
        Particle n;
        n.x = axOf(st) + rand(rng, -30.0, 30.0) * st.k;       // L1013
        n.y = ayOf(st) - 130.0 * st.k;
        n.vx = rand(rng, -0.6, 0.6);                          // L1014
        n.vy = -1.2;
        n.life = 30;
        n.size = pick(rng, kParticleSizes);
        n.ch = pick(rng, kCelebrateNoteChs);                  // L1015
        n.col = "#ffb340";
        st.notes.push_back(n);
      }
    } else {
      const double tt = (t_ - (st.dur - 18)) / 18.0;          // L1019-1020
      bob = -46.0 * st.k * std::sin(kPi * std::min(tt, 1.0));
      if (t_ == st.dur - 18) {                                // L1021
        for (int i = 0; i < 3; i++) spawnHeart(st, rng);
      }
    }
    if (t_ >= st.dur) { say(st, "", 0); toIdle(st, rng); }    // L1023
  } else {
    toIdle(st, rng);                                          // L1026 未知状态兜底
  }

  // 本帧表情/形变回写 L1029-1033（applyPos/render/savePos/checkClickThrough 属 app/渲染任务）
  st.eyes = eyes;
  st.mouth = mouth;
  st.sw = sw;
  st.sh = sh;
  st.bob = bob;
  st.jx = jx;
  st.ck = ck;

  // 点击处理（事件帧近似）：pointerdown L1235-1239 + pointerup「点一下」L1300-1305。
  // 置于 switch 之后 = pet.html 的事件时序：本帧画面仍是旧态，下一帧进入新态分支。
  // 右键（L1236）交由 app 层 contextmenu/菜单处理，状态机不动。
  if (in.click == ClickKind::LeftBelly) {
    markAwake(st, rng);                                       // L1238
    if (st.state == "sleep" || st.state == "sleepy") {        // L1239
      wakeUp(st, true, in.cursorInWin, rng);
    } else {
      st.requestShowMain = true;                              // L1302 host.showMain
      if (st.state == "idle" || st.state == "croak" || st.state == "land" ||
          st.state == "startle") {                            // L1303
        startHappy(st, rng);
      }
    }
  }

  updateGaze(st, eyes, in.cursorInWin);                       // L1034
}

} // namespace pet
