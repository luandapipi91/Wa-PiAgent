// test_all.cpp — 合并重构产物（纯机械合并）：原 test_state.cpp + test_model.cpp + test_util.cpp +
// test_util_dpi.cpp + test_pipe.cpp 原样保序拼接；仅 include 区合并去重；
// 各段 helper 符号经核唯一（SeqRng/makeState/makeSleepState、FakeMeasure/countKind/checkEllipse、
// writeFile/failingWrite/FixedMeasure/mkEllipse/FixedMeasure60），无冲突更名；逻辑零改动。
#include "test_macros.h"

#include <cmath>
#include <cstddef>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <map>
#include <string>
#include <vector>

#include "src/pet_types.h"
#include "src/pet_core.h"
#include "src/frog_render.h"
#include "src/infra.h"

using namespace pet;

// ── 原 test_state.cpp ──
// 任务 3 测试：状态机待机/睡眠链（idle/sleepy/sleep/wake/startle）
// 全部抽样值按 pet.html 公式手算写死（确定性随机源 u=0.5）；注释行号 = pet.html 行号



namespace {

// 确定性随机源：按序弹出 uniform01 值（耗尽后循环）——手算抽样值依赖确定序列
class SeqRng : public Rng {
public:
  explicit SeqRng(std::vector<double> seq) : seq_(std::move(seq)) {}
  double uniform01() override {
    const double u = seq_[idx_ % seq_.size()];
    ++idx_;
    return u;
  }
private:
  std::vector<double> seq_;
  std::size_t idx_ = 0;
};

// 干净测试态：fx=(130,120)（窗口内 DIP）、k=1、启动段初始化（L1502-1503）
PetState makeState(Rng& rng) {
  PetState st;
  initState(st, rng);
  st.fx = 130.0;
  st.fy = 120.0;
  st.k = 1.0;
  return st;
}

// 手工构造成 sleep 态（与自然链 sleepy→sleep 的赋值一致，L984-988）：
// state=sleep / ticks=0 / sleep_t=0 / sleep_dur=563（绕开 45+563 帧自然长链）
PetState makeSleepState() {
  PetState st;
  SeqRng rng({0.5});
  initState(st, rng);
  st.fx = 130.0;
  st.fy = 120.0;
  st.k = 1.0;
  st.state = "sleep";
  st.ticks = 0;
  st.sleep_t = 0;
  st.sleep_dur = 563;
  return st;
}

constexpr double kFarX = 500.0, kFarY = 500.0; // 「远处」光标：不触发凑脸/睡眠凑近

TickInput farInput(ClickKind click = ClickKind::None) {
  TickInput in;
  in.cursorInWin = {kFarX, kFarY};
  in.click = click;
  return in;
}

} // namespace

bool test_state() {
  int before = g_fail;

  // 启动段初始化（L1502-1503）：u=0.5 手算
  {
    PetState st;
    SeqRng rng({0.5});
    initState(st, rng);
    CHECK(st.sleep_after == 2250);            // randi(1750,2750)=floor(1750+0.5*1001)=floor(2250.5)
    CHECK(st.sleep_dur == 563);               // randi(375,750)=floor(375+0.5*376)
    CHECK(st.state == "idle" && st.dur == 60);              // st 字面量 L380
    CHECK(st.blink_in == 60 && st.blink_left == 0);         // L392
    CHECK(st.next_hop_t == 350 && st.next_special_t == 1250); // L407
    ACHECK(st.pogx, 2); ACHECK(st.pogy, 2);                 // L399
    CHECK(st.facing == 1 && st.eyes == "open" && st.mouth == "smile"); // L385-386
    CHECK(st.last_sing == -99999 && st.last_hunt == -99999);           // L402
  }

  // ① markAwake（L414-418）：awake_t=0、sleep_after=randi、next_* 推迟
  {
    PetState st;
    st.total = 1100;
    st.next_hop_t = 350;
    st.next_special_t = 1250;
    SeqRng rng({0.5});
    markAwake(st, rng);
    CHECK(st.awake_t == 0);
    CHECK(st.sleep_after == 2250);
    CHECK(st.next_hop_t == 1300);           // max(350, 1100+200)
    CHECK(st.next_special_t == 1700);       // max(1250, 1100+600)
  }
  {
    // sleep_after 恒在 [1750,2750]（随机源冒烟 1000 次）
    Mt19937Rng rng(42);
    for (int i = 0; i < 1000; ++i) {
      PetState st;
      markAwake(st, rng);
      CHECK(1750 <= st.sleep_after && st.sleep_after <= 2750);
    }
  }

  // ① idle：awake_t > sleep_after → sleepy（L742-745 严格大于；菜单展开抑制 L739-740）
  {
    SeqRng rng({0.5});
    PetState st = makeState(rng);
    st.awake_t = 10;
    st.sleep_after = 10;
    TickInput in = farInput();
    in.menuOpen = true;                     // 菜单展开：过阈值也不困
    tickCore(st, in, rng);
    CHECK(st.state == "idle");
    in.menuOpen = false;
    tickCore(st, in, rng);                  // 本帧入 sleepy（分支内 assign ticks=0）
    CHECK(st.state == "sleepy");
    CHECK(st.dur == 45);                                        // L743
    CHECK(st.bubble_text == "呼...困了..." && st.bubble_left == 45); // L744
    tickCore(st, in, rng);                  // sleepy 第 2 帧：menuOpen 抑制帧也在走 total → 已走 3
    CHECK(st.state == "sleepy");
    ACHECK(st.bob, std::sin(3 * 0.10) * 1.2 * 1.0);             // L983 公式手算（total=3）
    CHECK(st.eyes == "closed");                                 // L982
  }

  // ② sleepy 满 dur(45) → sleep（L984-988）：say "Z z z" 80、sleep_dur=u0.5→563
  {
    SeqRng rng({0.5});
    PetState st = makeState(rng);
    st.awake_t = 10;
    st.sleep_after = 10;
    TickInput in = farInput();
    tickCore(st, in, rng);                  // idle→sleepy
    for (int i = 0; i < 44; ++i) tickCore(st, in, rng); // sleepy ticks 1..44
    CHECK(st.state == "sleepy");
    tickCore(st, in, rng);                  // ticks=45 ≥ 45 → sleep
    CHECK(st.state == "sleep");
    CHECK(st.ticks == 0 && st.sleep_t == 0);
    CHECK(st.sleep_dur == 563);
    CHECK(st.bubble_text == "Z z z" && st.bubble_left == 80);
    tickCore(st, in, rng);                  // sleep 第 2 帧：sleep_t=1
    CHECK(st.sleep_t == 1);
    CHECK(st.bubble_left == 79);            // 帧头 -1（L660）
  }

  // ② 自然醒：sleep_t ≥ sleep_dur → wakeUp(false)（L999-1000）→ wake → 40 帧回 idle
  {
    SeqRng rng({0.5});
    PetState st = makeSleepState();
    TickInput in = farInput();
    for (int i = 0; i < 562; ++i) tickCore(st, in, rng); // sleep_t 1..562
    CHECK(st.state == "sleep");
    tickCore(st, in, rng);                  // sleep_t=563 ≥ 563 → wakeUp(false)
    CHECK(st.state == "wake");
    CHECK(st.dur == 40);                    // L593
    CHECK(st.bubble_text == "哈~睡饱啦" && st.bubble_left == 35);
    CHECK(st.drops.size() == 5);            // L578-587：sleep 态醒来也生成 5 滴水珠
    for (int i = 0; i < 39; ++i) tickCore(st, in, rng); // wake ticks 1..39
    CHECK(st.state == "wake");
    tickCore(st, in, rng);                  // ticks=40 ≥ 40 → toIdle
    CHECK(st.state == "idle");
    CHECK(st.dur == 115);                   // randi(60,170) u=0.5: floor(60+0.5*111)=115
  }

  // ②/入口一：睡眠中光标凑近 → wakeUp(true)（L995-998 near → L577-595）
  {
    SeqRng rng({0.5});
    PetState st = makeSleepState();
    TickInput in = farInput();
    in.cursorInWin = {130.0, 120.0};        // |0|<80K 且 120-170<120<120+15 → near
    tickCore(st, in, rng);
    CHECK(st.state == "startle");
    CHECK(st.dur == 18);                    // L590
    CHECK(st.bubble_text == "吓醒啦！！" && st.bubble_left == 30);
    ACHECK(st.dgx, 10.0);                   // gp.x <= fx → +10K（L591）
    ACHECK(st.dgy, 4.0 * 1.0);              // L592
    CHECK(st.sleep_t == 0);                 // L589
    CHECK(st.awake_t == 0 && st.sleep_after == 2250); // markAwake L588→L414-418
    CHECK(st.drops.size() == 5);            // L583-587
    if (st.drops.size() == 5) {
      // nx = AX + dgx + jx + 6K = 130+0+0+6；ny = AY + bob + dgy - 73K = 183+0+0-73
      ACHECK(st.drops[0].x, 136.0);
      ACHECK(st.drops[0].y, 110.0);
      CHECK(st.drops[0].life == 16);
      // a=rand(0,6.283) u=0.5→3.1415；sp=rand(1.2,2.6) u=0.5→1.9
      const double a = 0.5 * 6.283, sp = 1.2 + 0.5 * (2.6 - 1.2);
      ACHECK(st.drops[0].vx, std::cos(a) * sp * 1.0);
      ACHECK(st.drops[0].vy, std::sin(a) * sp * 1.0);
    }
    // startle 第 2 帧：dgx/dgy *= 0.82（L819-820）；水珠步进 +0.12 重力（L668）
    TickInput in2 = farInput();
    tickCore(st, in2, rng);
    CHECK(st.state == "startle");
    ACHECK(st.dgx, 10.0 * 0.82);
    ACHECK(st.dgy, 4.0 * 0.82);
    if (st.drops.size() == 5) {
      ACHECK(st.drops[0].y, 110.0 + std::sin(0.5 * 6.283) * 1.9);
      ACHECK(st.drops[0].vy, std::sin(0.5 * 6.283) * 1.9 + 0.12);
    }
  }

  // 入口二：sleep / sleepy 态左键点击 → wakeUp(true)（L1237-1239）
  {
    SeqRng rng({0.5});
    PetState st = makeSleepState();
    TickInput in = farInput(ClickKind::LeftBelly);
    in.cursorInWin = {500.0, 120.0};        // 远离（不 near），纯点击路径；gp.x>fx → dgx=-10K
    tickCore(st, in, rng);
    CHECK(st.state == "startle");
    CHECK(st.bubble_text == "吓醒啦！！" && st.bubble_left == 30);
    ACHECK(st.dgx, -10.0);                  // gp.x > fx → -10K（L591 反向分支）
    CHECK(st.requestShowMain == false);     // pointerdown 分支 return，不走 pointerup 唤回
    CHECK(st.sleep_after == 2250);          // L1238 markAwake
  }
  {
    SeqRng rng({0.5});
    PetState st = makeState(rng);
    st.state = "sleepy"; st.ticks = 0; st.dur = 45;
    TickInput in = farInput(ClickKind::LeftBelly);
    tickCore(st, in, rng);
    CHECK(st.state == "startle");           // sleepy 点击同样吓醒（L1239）
    CHECK(st.bubble_text == "吓醒啦！！");
    CHECK(st.drops.size() == 5);            // L578：sleepy 也在生成集合内
  }

  // ④/入口三：idle 光标凑脸 <55K → startle（L705-713，say "！？" 16、startle_cd=220）
  {
    SeqRng rng({0.5});
    PetState st = makeState(rng);
    TickInput in = farInput();
    in.cursorInWin = {100.0, 25.0};         // ddx=30, ddy=(120-95)-25=0, d=30<55
    tickCore(st, in, rng);
    CHECK(st.state == "startle");
    CHECK(st.dur == 18);
    CHECK(st.bubble_text == "！？" && st.bubble_left == 16);  // L711
    ACHECK(st.dgx, 30.0 / 30.0 * 10.0);     // L710：ddx/dd*10K
    ACHECK(st.dgy, 0.0 / 30.0 * 5.0);       // L710：ddy/dd*5K
    CHECK(st.startle_cd == 220);            // L712
    CHECK(st.awake_t == 0 && st.sleep_after == 2250); // L709 markAwake
    for (int i = 0; i < 18; ++i) tickCore(st, in, rng); // startle ticks 1..18
    CHECK(st.state == "idle");              // ticks=18 ≥ 18 → dgx=dgy=0 + toIdle（L821）
    CHECK(st.dur == 115);
    ACHECK(st.dgx, 0); ACHECK(st.dgy, 0);
    tickCore(st, in, rng);                  // 回 idle 第 1 帧：cd 递减（L706）
    CHECK(st.startle_cd == 219);
  }

  // ⑤ 眨眼（L697-703）：blink_in 倒计到 0 → blink_left=4 帧 closed，blink_in=randi(50,130)
  {
    SeqRng rng({0.5});
    PetState st = makeState(rng);
    TickInput in = farInput();
    for (int i = 0; i < 59; ++i) tickCore(st, in, rng); // blink_in 60→1
    CHECK(st.blink_in == 1 && st.eyes == "open");
    tickCore(st, in, rng);                  // blink_in 0 → 触发
    CHECK(st.blink_left == 4);
    CHECK(st.blink_in == 90);               // randi(50,130) u=0.5: floor(50+0.5*81)=90
    CHECK(st.eyes == "open");               // 触发帧仍 open（下帧才闭眼）
    tickCore(st, in, rng);                  // 第 1 个闭眼帧
    CHECK(st.eyes == "closed" && st.blink_left == 3);
    tickCore(st, in, rng);
    CHECK(st.eyes == "closed" && st.blink_left == 2);
    tickCore(st, in, rng);
    CHECK(st.eyes == "closed" && st.blink_left == 1);
    tickCore(st, in, rng);
    CHECK(st.eyes == "closed" && st.blink_left == 0);
    tickCore(st, in, rng);
    CHECK(st.eyes == "open");               // 闭眼结束
    CHECK(st.blink_in == 89);               // 恢复倒计
  }

  // ⑥ updateGaze（L617-651）
  {
    // ⑥-a 闭眼帧不更新瞳孔（L618 return）：sleep 态 pogx/pogy 保持 (2,2)
    SeqRng rng({0.5});
    PetState st = makeSleepState();
    TickInput in = farInput();
    tickCore(st, in, rng);
    CHECK(st.eyes == "closed");
    ACHECK(st.pogx, 2); ACHECK(st.pogy, 2);
    // ⑥-b 鼠标静止 ≥GAZE_IDLE_TICKS(100) → 目标 (0,2)（L640-641）；插值 0.35（L648-649）
    PetState st2 = makeState(rng);
    st2.mouse_idle_t = 99;
    st2.last_gp = Vec2{200.0, 200.0};       // 光标不动 → 本帧 mit=100
    TickInput in2 = farInput();
    in2.cursorInWin = {200.0, 200.0};
    tickCore(st2, in2, rng);
    CHECK(st2.mouse_idle_t == 100);
    ACHECK(st2.pogx, 2 + (0 - 2) * 0.35);   // = 1.3
    ACHECK(st2.pogy, 2 + (2 - 2) * 0.35);   // = 2
    tickCore(st2, in2, rng);
    ACHECK(st2.pogx, 1.3 + (0 - 1.3) * 0.35); // = 0.845
  }
  {
    // ⑥-c 非静止远距：d=400 → kk=clamp((400-140)/260,0,1)=1 → tgx=0, tgy=10（L643-646）
    SeqRng rng({0.5});
    PetState st = makeState(rng);           // oy = 120-113*1 = 7
    TickInput in = farInput();
    in.cursorInWin = {130.0, 407.0};        // dxm=0, dym=400
    tickCore(st, in, rng);
    ACHECK(st.pogx, 2 + (0 - 2) * 0.35);    // ux=0
    ACHECK(st.pogy, 2 + (10 - 2) * 0.35);   // tgy=2*(1-1)+1*10*1=10 → 4.8
  }
  {
    // ⑥-d 中距 kk：d=200 → kk=60/260 → tgy=2+8kk（uy=1）
    SeqRng rng({0.5});
    PetState st = makeState(rng);
    TickInput in = farInput();
    in.cursorInWin = {130.0, 207.0};        // dym = 207-7 = 200
    tickCore(st, in, rng);
    const double kk = 60.0 / 260.0;
    ACHECK(st.pogx, 2 + (0 - 2) * 0.35);
    ACHECK(st.pogy, 2 + (2 * (1 - kk) + 10 * kk - 2) * 0.35);
  }
  {
    // ⑥-e look 态目光：左右扫视 tgx=9·sin(ticks·0.22)、tgy=2+1.5·sin(ticks·0.13)
    //（终审 I-4：基线 L631-634，look 可达——特技权重 10 + 菜单「左顾右盼」）
    SeqRng rng({0.5});
    PetState st = makeState(rng);
    st.state = "look"; st.ticks = 0; st.dur = 55;  // kLookDur
    TickInput in = farInput();              // 光标位置无关：look 分支不读 cursor
    tickCore(st, in, rng);                  // ticks=1 → tgx=9·sin(0.22), tgy=2+1.5·sin(0.13)
    CHECK(st.eyes == "open");
    ACHECK(st.pogx, 2 + (9.0 * std::sin(0.22) - 2.0) * 0.35);
    ACHECK(st.pogy, 2 + (2.0 + 1.5 * std::sin(0.13) - 2.0) * 0.35);
  }
  {
    // ⑥-f blep 态目光：看舌头方向 tgx=facing、tgy=6（终审 I-4：基线 L635-637）
    SeqRng rng({0.5});
    PetState st = makeState(rng);
    st.state = "blep"; st.ticks = 0; st.dur = 50;  // kBlepDur
    st.facing = 1;
    TickInput in = farInput();
    tickCore(st, in, rng);                  // ticks=1 < 50 仍在 blep
    ACHECK(st.pogx, 2 + (1.0 - 2.0) * 0.35);   // = 1.65
    ACHECK(st.pogy, 2 + (6.0 - 2.0) * 0.35);   // = 3.4
    // 反向：facing=-1 → tgx=-1
    SeqRng rng2({0.5});
    PetState st2 = makeState(rng2);
    st2.state = "blep"; st2.ticks = 0; st2.dur = 50;
    st2.facing = -1;
    tickCore(st2, in, rng2);
    ACHECK(st2.pogx, 2 + (-1.0 - 2.0) * 0.35); // = 0.95
    ACHECK(st2.pogy, 3.4);
  }

  // ⑦ ensureAwake（L419-422）：三态任一 → toIdle + markAwake；idle 态仅 markAwake
  {
    const char* states[] = {"sleepy", "sleep", "wake"};
    for (const char* s : states) {
      SeqRng rng({0.5});
      PetState st = makeState(rng);
      st.state = s;
      st.ticks = 5;
      st.dgx = 10; st.dgy = 5; st.jx = 3; st.ck = 2;
      ensureAwake(st, rng);
      CHECK(st.state == "idle");
      CHECK(st.ticks == 0);
      CHECK(st.dur == 115);                 // toIdle randi(60,170)（L424）
      ACHECK(st.dgx, 0); ACHECK(st.dgy, 0); ACHECK(st.jx, 0); ACHECK(st.ck, 1);
      CHECK(!st.bub.has_value());           // L425
      CHECK(st.awake_t == 0 && st.sleep_after == 2250); // markAwake（L415-416）
    }
    SeqRng rng({0.5});
    PetState st = makeState(rng);
    st.state = "startle";                   // 不在三态集合：不 toIdle
    st.awake_t = 7;
    ensureAwake(st, rng);
    CHECK(st.state == "startle");
    CHECK(st.awake_t == 0);                 // markAwake 仍执行（L422）
  }

  // 账本裁决#2：点击唤回主窗 + startHappy（L1237-1239 pointerdown / L1300-1305 pointerup）
  {
    SeqRng rng({0.5});
    PetState st = makeState(rng);
    st.awake_t = 100;                       // markAwake 应清零
    TickInput in = farInput(ClickKind::LeftBelly);
    tickCore(st, in, rng);
    CHECK(st.requestShowMain == true);      // L1302 host.showMain
    CHECK(st.state == "happy");             // idle ∈ startHappy 集合（L1303）
    CHECK(st.dur == 18);                    // L453
    CHECK(st.facing == 1);                  // u=0.5：Math.random()<0.5 为 false → 1（L454）
    CHECK(st.awake_t == 0);                 // L1238 markAwake
  }
  {
    SeqRng rng({0.5});
    PetState st = makeState(rng);
    st.state = "wake"; st.ticks = 0; st.dur = 40;
    TickInput in = farInput(ClickKind::LeftBelly);
    tickCore(st, in, rng);
    CHECK(st.requestShowMain == true);      // 唤回主窗仍执行（L1302）
    CHECK(st.state == "wake");              // wake ∉ startHappy 集合（L1303）
  }
  {
    SeqRng rng({0.5});
    PetState st = makeSleepState();
    TickInput in = farInput(ClickKind::Right);
    tickCore(st, in, rng);
    CHECK(st.state == "sleep");             // 右键交菜单（L1236 return），状态机不动
    CHECK(st.requestShowMain == false);
  }

  // 收尾钩子核对：眨眼外的 idle 帧字段回写（L1029-1033）
  {
    SeqRng rng({0.5});
    PetState st = makeState(rng);
    TickInput in = farInput();
    tickCore(st, in, rng);                  // idle 第 1 帧：ticks=1
    CHECK(st.state == "idle");
    ACHECK(st.bob, std::sin(1 * 0.22) * 2.0 * 1.0); // L696
    CHECK(st.mouth == "smile");             // 默认嘴型
    CHECK(st.total == 1 && st.ticks == 1);
  }

  // ═══ 任务 4：位移链 hop/hop_home/land/drag/dizzy ═══

  // 归属屏（pet.html virt 默认值 L239：{l:0, t:0, r:1920, b:1040}）
  const Rect kHome{0.0, 1920.0, 0.0, 1040.0};

  // ① startHop(null)：dist ∈ ±[180,460]；air = clamp(dist/28, 13, 60)；jh = randi(55,90)*(1+min(dist/2000,0.8))
  {
    SeqRng rng({0.5});
    PetState st = makeState(rng);
    startHop(st, rng, kHome);               // 全默认 tx=null（L431）
    // 消耗顺序（L438-451）：randi(180,460)=floor(180+0.5*281)=320 → 方向 0.5<0.5 false → +1
    // → tx=130+320=450 → y1=randi(80,986)=floor(80+0.5*907)=533
    // dist=hypot(320,413)≈522.465 → air=round(clamp(522.465/28,13,60))=round(18.659)=19
    CHECK(st.state == "hop" && st.ticks == 0);            // L453
    CHECK(st.x0 == 130.0 && st.y0 == 120.0);              // L450 x0=fx,y0=fy
    CHECK(st.x1 == 450.0 && st.y1 == 533.0);              // L450
    CHECK(st.air == 19);                                  // L449
    ACHECK(st.jh, 73.0 * (1.0 + std::hypot(320.0, 413.0) / 2000.0)); // L451 randi(55,90)=73
    CHECK(st.facing == 1);                                // L452 x1>=fx → 1
    CHECK(!st.hop_intent.has_value());                    // intent=null（L453）
    CHECK(180 <= st.x1 - st.x0 && st.x1 - st.x0 <= 460);  // dist ∈ ±[180,460]（L438）
  }

  // ② 起跳记录 hop_home（returning=false 时）；落点 clamp 到归属屏 ± PET_EDGE_MARGIN；
  //    纵向 yLo=home.t+80K, yHi=home.b-54K
  {
    SeqRng rng({0.5});
    PetState st = makeState(rng);
    st.hop_home.reset();
    startHop(st, rng, kHome);
    CHECK(st.hop_home.has_value());                       // L433 出游跳记录起跳点
    ACHECK(st.hop_home->x, 130.0);
    ACHECK(st.hop_home->y, 120.0);
  }
  {
    // tx 超右边界 → clamp 到 home.r-margin=1908（L442）；ty 超上界 → yHi=986（L446-447）
    // dist=hypot(4870,866)≈4946.4 → air=round(clamp(176.7,13,60))=60（L449 上限）
    SeqRng rng({0.5});
    PetState st = makeState(rng);
    startHop(st, rng, kHome, 5000.0, std::nullopt, false, 2000.0);
    CHECK(st.x1 == 1908.0);
    CHECK(st.y1 == 986.0);                  // yHi=round(1040-54*1)（L444）
    CHECK(st.air == 60);
  }
  {
    // ty 低于 yLo → yLo=round(home.t+80K)=80（L443/L446 clamp）
    SeqRng rng({0.5});
    PetState st = makeState(rng);
    startHop(st, rng, kHome, 450.0, std::nullopt, false, -50.0);
    CHECK(st.y1 == 80.0);
    CHECK(st.x1 == 450.0);
  }
  {
    // 自发跳反向：u=0.2 → randi(180,460)=236、0.2<0.5 → -1 → tx=130-236=-106 → clamp 左边界 12
    // facing=-1（x1<fx，L452）；hop_home 仍记录 {130,120}
    //（序列前 2 个 0.2 被 makeState→initState 的 sleep_after/sleep_dur 消耗）
    SeqRng rng({0.2, 0.2, 0.2, 0.2, 0.5, 0.5});
    PetState st = makeState(rng);
    startHop(st, rng, kHome);
    CHECK(st.x1 == 12.0);
    CHECK(st.facing == -1);
    CHECK(st.hop_home.has_value());
    ACHECK(st.hop_home->x, 130.0);
    ACHECK(st.hop_home->y, 120.0);
  }
  {
    // returning=true 回跳段不再记录 hop_home（L433 条件 !returning；防 A→B→A 循环）
    SeqRng rng({0.5});
    PetState st = makeState(rng);
    st.hop_home = Vec2{88.0, 66.0};
    startHop(st, rng, kHome, 300.0, std::nullopt, true, 400.0);
    ACHECK(st.hop_home->x, 88.0);           // 原挂起不被覆盖
    ACHECK(st.hop_home->y, 66.0);
  }

  // ③ hop 抛物线抽样：t=air/2 时达峰值（对照 pet.html hop 分支 y 公式），落地 t≥air → Land(dur 5)
  {
    // 显式 tx=450/ty=420：dist=hypot(320,300)≈438.632 → air=round(15.665)=16（偶数便于 tt=0.5）
    // jh=73*(1+438.632/2000)；hop 帧轴（L766-773）：t≤5 蹲伏 / 5<t≤5+air 抛物线 / 5+air<t≤5+air+5 落地挤压
    SeqRng rng({0.5});
    PetState st = makeState(rng);
    startHop(st, rng, kHome, 450.0, std::nullopt, false, 420.0);
    TickInput in = farInput();
    in.homeRect = kHome;
    for (int i = 0; i < 5; ++i) tickCore(st, in, rng);    // ticks=1..5：蹲伏段
    CHECK(st.state == "hop");
    ACHECK(st.fx, 130.0); ACHECK(st.fy, 120.0);           // L766 fx=x0, fy=y0
    ACHECK(st.sw, 1.12); ACHECK(st.sh, 0.84);             // L766
    for (int i = 0; i < 8; ++i) tickCore(st, in, rng);    // ticks=13 = 5+air/2：峰值
    const double tt13 = 8.0 / 16.0;
    const double jh3 = 73.0 * (1.0 + std::hypot(320.0, 300.0) / 2000.0);
    ACHECK(st.fx, 130.0 + (450.0 - 130.0) * tt13);        // L769 fx=x0+(x1-x0)*tt
    ACHECK(st.fy, 120.0 + (420.0 - 120.0) * tt13 - jh3 * std::sin(3.141592653589793 * tt13)); // L770
    ACHECK(st.sw, 0.94); ACHECK(st.sh, 1.08);             // L771
    for (int i = 0; i < 8; ++i) tickCore(st, in, rng);    // ticks=21 = 5+air：落至终点
    ACHECK(st.fx, 450.0); ACHECK(st.fy, 420.0);           // L770 tt=1（sin(π)=0）
    tickCore(st, in, rng);                                // ticks=22：落地挤压段（5 帧）
    ACHECK(st.sw, 1.10); ACHECK(st.sh, 0.87);             // L773
    ACHECK(st.fx, 450.0); ACHECK(st.fy, 420.0);
  }

  // ④ hopTargetIfReturn：偏离 >2 → 返回起点且清挂起；returning 跳不再记录 hop_home（防 A→B→A 循环）
  {
    SeqRng rng({0.5});
    PetState st = makeState(rng);
    st.hop_home = Vec2{100.0, 100.0};
    st.fx = 105.0; st.fy = 103.0;
    const std::optional<Vec2> back = hopTargetIfReturn(st); // L456-464
    CHECK(back.has_value() && back->x == 100.0 && back->y == 100.0); // 偏离 hypot(5,3)>2 → 返回（L460）
    CHECK(!st.hop_home.has_value());                       // L459 清挂起
    CHECK(!hopTargetIfReturn(st).has_value());             // 已清 → null（L464）
    st.hop_home = Vec2{100.0, 100.0};
    st.fx = 101.0; st.fy = 100.0;                          // 偏离 hypot(1,0)=1 ≤ 2
    CHECK(!hopTargetIfReturn(st).has_value());             // L460 条件不满足 → null
    CHECK(!st.hop_home.has_value());                       // 挂起仍被清（L459）
  }
  {
    // 完整 A→B→A 循环：出游跳走满 30 帧结算（t=30 > 5+16+5）→ 回跳（L781 startHop(back,true)）
    // → 再走 30 帧 → hop_home 已空 → back=null → toIdle（L786）
    SeqRng rng({0.5});
    PetState st = makeState(rng);
    startHop(st, rng, kHome, 450.0, std::nullopt, false, 420.0); // A→B，记录 hop_home={130,120}
    TickInput in = farInput();
    in.homeRect = kHome;
    for (int i = 0; i < 30; ++i) tickCore(st, in, rng);
    CHECK(st.state == "hop");                              // 回跳已启动（L781）
    CHECK(st.x0 == 450.0 && st.y0 == 420.0);               // 起点=B（L750 x0=fx）
    CHECK(st.x1 == 130.0 && st.y1 == 120.0);               // 落点=原起跳点 A（tx/ty=back）
    CHECK(!st.hop_home.has_value());                       // ★ returning 不再记录（L433）防 A→B→A
    for (int i = 0; i < 30; ++i) tickCore(st, in, rng);
    CHECK(st.state == "idle");                             // 回跳结算：back=null → toIdle（L786）
  }

  // ⑤ drag：swing 目标 = clamp(-vx*1.4, ±38) 插值 0.25；|vx|>22 连续 >10 帧 → will_dizzy；
  //    finishDrag：will_dizzy → Dizzy(dur 40) 否则 Land；均 markAwake + 请求落盘（app 层标志位）
  {
    SeqRng rng({0.5});
    PetState st = makeState(rng);
    st.state = "drag";
    TickInput in = farInput();
    in.winXVelocity = 10.0;
    tickCore(st, in, rng);
    ACHECK(st.swing, clamp(-10.0 * 1.4, -38.0, 38.0) * 0.25);          // L683 目标 -14 插值 0.25
    in.winXVelocity = 30.0;
    tickCore(st, in, rng);
    ACHECK(st.swing, -3.5 + (-38.0 - -3.5) * 0.25);        // 目标 clamp(-42)=-38
    CHECK(st.shake == 1);                                  // L684
    for (int i = 0; i < 9; ++i) tickCore(st, in, rng);     // 连续 |vx|>22 → shake=10
    CHECK(st.shake == 10);
    CHECK(!st.will_dizzy);                                 // L686：shake>10 才置位
    tickCore(st, in, rng);                                 // shake=11 → will_dizzy
    CHECK(st.shake == 11);
    CHECK(st.will_dizzy);                                  // L686
    CHECK(st.state == "drag");
    CHECK(st.eyes == "wide" && st.mouth == "o");           // L812
    ACHECK(st.sw, 0.97); ACHECK(st.sh, 1.05);
    st.shake = 5; st.will_dizzy = false;
    in.winXVelocity = 0.0;                                 // |vx|≤22 → 递减不归零（L685）
    tickCore(st, in, rng);
    CHECK(st.shake == 4);
  }
  {
    // finishDrag：will_dizzy → Dizzy(dur 40)（L1295）；markAwake + requestSaveConfig（L1297-1298）
    SeqRng rng({0.5});
    PetState st = makeState(rng);
    st.state = "drag";
    st.grab = GrabPoint{500.0, 500.0, 300.0, 200.0};
    st.awake_t = 99;
    st.will_dizzy = true;
    releaseGrab(st, rng);                                  // pointerup（L1272-1281）
    CHECK(st.state == "dizzy");
    CHECK(st.dur == 40);                                   // L1295
    CHECK(st.shake == 0 && !st.will_dizzy);                // L1295
    CHECK(st.requestSaveConfig == true);                   // saveConfig（L1298）→ app 层落盘标志位
    CHECK(st.awake_t == 0);                                // markAwake（L1297）
    CHECK(st.sleep_after == 2250);                         // markAwake randi u=0.5
    CHECK(!st.grab.has_value());                           // L1280 st.grab=null
    TickInput in = farInput();
    tickCore(st, in, rng);
    CHECK(st.eyes == "dizzy" && st.mouth == "wavy");       // L825
    ACHECK(st.jx, 3.5 * 1.0 * std::sin(1 * 0.5) * (1.0 - 1.0 / 40.0)); // L826 t_=1
    for (int i = 0; i < 39; ++i) tickCore(st, in, rng);    // dizzy ticks 2..40
    CHECK(st.state == "idle");                             // t=40 ≥ dur=40 → toIdle（L827）
  }
  {
    // finishDrag 无 dizzy → Land(dur 5)（L1296）→ land 满 5 帧 toIdle（L814）
    SeqRng rng({0.5});
    PetState st = makeState(rng);
    st.state = "drag";
    st.grab = GrabPoint{500.0, 500.0, 300.0, 200.0};
    releaseGrab(st, rng);
    CHECK(st.state == "land");
    CHECK(st.dur == 5);
    CHECK(st.requestSaveConfig == true);
    TickInput in = farInput();
    for (int i = 0; i < 4; ++i) tickCore(st, in, rng);
    CHECK(st.state == "land");
    ACHECK(st.sw, 1.10); ACHECK(st.sh, 0.86);              // L814
    tickCore(st, in, rng);                                 // ticks=5 ≥ 5 → toIdle
    CHECK(st.state == "idle");
  }

  // ⑥ 拖动中 fx = wx0+dx+kWinMaxW/2（屏幕 DIP 域），clamp 归属屏 ± margin
  {
    SeqRng rng({0.5});
    PetState st = makeState(rng);
    // pointerdown 左键（L1241-1243）：grab=[gp.x,gp.y,winX,winY]、丢弃挂起跳回、moved=false
    st.hop_home = Vec2{88.0, 66.0};
    beginGrab(st, 500.0, 500.0, 300.0, 200.0);
    CHECK(st.grab.has_value());
    ACHECK(st.grab->gx, 500.0); ACHECK(st.grab->wx, 300.0);
    CHECK(!st.hop_home.has_value());                       // L1242 用户上手即接管位置
    CHECK(!st.moved);                                      // L1243
    CHECK(st.state == "idle");
    updateDrag(st, Vec2{503.0, 502.0}, 300.0, 200.0, kHome); // |dx|+|dy|=5 ≤ 6：未成拖
    CHECK(!st.moved && st.state == "idle");                // L1252
    updateDrag(st, Vec2{507.0, 502.0}, 300.0, 200.0, kHome); // |7|+|2|=9 > 6：成拖
    CHECK(st.moved && st.state == "drag");                 // L1253-1254
    CHECK(st.ticks == 0);                                  // L1255
    CHECK(!st.hop_intent.has_value());                     // L1256 清挂起 intent
    ACHECK(st.fx, 300.0 + 7.0 + 560.0 / 2.0);              // =587（L1260 wx0+dx+WIN_MAX_W/2）
    ACHECK(st.fy, 200.0 + 2.0 + 660.0 / 2.0);              // =532（L1263 wy0+dy+WIN_MAX_H/2）
  }
  {
    // 越界 clamp：右 → home.r-margin=1908（L1260）；下 → frogFyRange max=round(1040-54K)=986（L305）
    SeqRng rng({0.5});
    PetState st = makeState(rng);
    beginGrab(st, 0.0, 0.0, 1600.0, 800.0);
    updateDrag(st, Vec2{100.0, 100.0}, 1600.0, 800.0, kHome); // dx=100,dy=100
    ACHECK(st.fx, 1908.0);                                 // clamp(1600+100+280, 12, 1908)
    ACHECK(st.fy, 986.0);                                  // clamp(800+100+330, 80, 986)
    beginGrab(st, 0.0, 0.0, -1000.0, -500.0);              // 左/上越界
    updateDrag(st, Vec2{50.0, -10.0}, -1000.0, -500.0, kHome);
    ACHECK(st.fx, 12.0);                                   // clamp(-670, 12, 1908)
    ACHECK(st.fy, 80.0);                                   // clamp(-180, 80, 986)
  }
  {
    // 睡眠态按下成 grab + LDown 置 LeftBelly 吓醒（终审 I-1：基线 L1239 wakeUp(true) 后
    // return 不建 grab；裁定改为「吓醒 + 建立 grab 让用户能继续拖」，接缝：
    // beginGrab 不再拦截 sleep/sleepy，app 层对睡眠态 LDown 直接置 LeftBelly）
    SeqRng rng({0.5});
    PetState st = makeSleepState();
    st.hop_home = Vec2{88.0, 66.0};
    beginGrab(st, 500.0, 500.0, 300.0, 200.0);
    CHECK(st.grab.has_value());                            // 睡眠态也建 grab（拖动通道）
    ACHECK(st.grab->gx, 500.0); ACHECK(st.grab->wx, 300.0);
    CHECK(!st.hop_home.has_value());                       // L1242 用户上手即接管位置
    CHECK(!st.moved);                                      // L1243
    CHECK(st.state == "sleep");                            // beginGrab 不改状态，吓醒交给 click 分支
    // click 事件帧（app 层 LDown 置 LeftBelly）→ wakeUp(true) → startle（吓醒路径触发）
    TickInput in = farInput(ClickKind::LeftBelly);
    in.cursorInWin = {500.0, 120.0};                       // 远离（不 near），纯点击路径
    tickCore(st, in, rng);
    CHECK(st.state == "startle");
    CHECK(st.bubble_text == "吓醒啦！！" && st.bubble_left == 30);
    CHECK(st.requestShowMain == false);                    // 吓醒不唤回主窗（基线 pointerup 无效果）
    // grab 仍在：用户可继续拖（moved → drag，基线睡眠态原本拖不起来的增强，裁定允许）
    updateDrag(st, Vec2{600.0, 600.0}, 300.0, 200.0, kHome);
    CHECK(st.moved && st.state == "drag");                 // 拖动接管（L1253-1254）
  }
  {
    // 困倦态（sleepy）同样成 grab 且点击吓醒
    SeqRng rng({0.5});
    PetState st = makeState(rng);
    st.state = "sleepy"; st.ticks = 0; st.dur = 45;
    beginGrab(st, 500.0, 500.0, 300.0, 200.0);
    CHECK(st.grab.has_value());
    TickInput in = farInput(ClickKind::LeftBelly);
    tickCore(st, in, rng);
    CHECK(st.state == "startle");                          // sleepy 点击同样吓醒（L1239）
    CHECK(st.bubble_text == "吓醒啦！！");
    CHECK(st.drops.size() == 5);                           // L578：sleepy 也在生成集合内
  }

  // ═══ 任务 5：表演链 + 双轨调度 ═══

  // ① SPECIALS 权重抽取：固定种子下统计分布偏移 < 5%；抽中后 last_events 防重复（最近 3 个不重抽）
  {
    // 1a 权重表数据逐字（L162-163 全表 10 项）+ 本版启用子集（croak/yawn/look/blep/blow）
    const char* names[] = {"croak", "yawn", "look", "puff", "blep",
                           "blow", "sneeze", "sing", "hunt", "curious"};
    const int weights[] = {12, 5, 10, 8, 8, 6, 5, 6, 8, 6};
    const bool enabled[] = {true, true, true, false, true, true, false, false, false, false};
    int n = 0;
    for (const SpecialEntry& e : kSpecialsTable) { (void)e; ++n; }
    CHECK(n == 10);
    for (int i = 0; i < n; ++i) {
      CHECK(std::string(kSpecialsTable[i].name) == names[i]);
      CHECK(kSpecialsTable[i].weight == weights[i]);
      CHECK(kSpecialsTable[i].enabled == enabled[i]);
    }
  }
  {
    // 1b 分布：Mt19937Rng(42) × 100000，每轮清防重复窗（单考权重抽取）；
    // 权重 croak12/yawn5/look10/blep8/blow6 总 41，阈值 = 相对期望偏移 5%
    Mt19937Rng rng(42);
    PetState st;
    std::map<std::string, int> freq;
    const int kN = 100000;
    for (int i = 0; i < kN; ++i) {
      st.last_events.clear();
      const std::optional<std::string> a = pickSpecial(st, rng);
      CHECK(a.has_value());
      if (a.has_value()) freq[*a]++;
    }
    CHECK(freq.size() == 5);   // 未启用的 puff/sneeze/sing/hunt/curious 抽不到
    CHECK(std::abs(freq["croak"] / double(kN) - 12.0 / 41.0) < 0.05 * 12.0 / 41.0);
    CHECK(std::abs(freq["yawn"] / double(kN) - 5.0 / 41.0) < 0.05 * 5.0 / 41.0);
    CHECK(std::abs(freq["look"] / double(kN) - 10.0 / 41.0) < 0.05 * 10.0 / 41.0);
    CHECK(std::abs(freq["blep"] / double(kN) - 8.0 / 41.0) < 0.05 * 8.0 / 41.0);
    CHECK(std::abs(freq["blow"] / double(kN) - 6.0 / 41.0) < 0.05 * 6.0 / 41.0);
  }
  {
    // 1c yawn 冷却（L567，YAWN_COOLDOWN=4500，L157）：距今 <4500 → 出池；恰 4500 → 不出（严格小于）
    // u=16/41：含 yawn（r=16 → 16-12=4>0 → 4-5<0）→ yawn；不含（r=16*36/41≈14.05 → croak 余 2.05）→ look
    SeqRng rng({16.0 / 41.0});
    PetState st = makeState(rng);
    st.last_yawn = st.total;
    CHECK(*pickSpecial(st, rng) == "look");
    st.last_yawn = st.total - 4500;
    CHECK(*pickSpecial(st, rng) == "yawn");
  }
  {
    // 1d 防重复链（经 tickCore 调度 L755 头插+slice(0,3)）：u=0.5 → look→yawn→blep→croak→look
    SeqRng rng({0.5});
    PetState st = makeState(rng);
    TickInput in = farInput();
    in.homeRect = kHome;
    auto fireSpecial = [&]() {
      int guard = 0;
      while (st.state != "idle" && ++guard < 200) tickCore(st, in, rng);
      st.next_hop_t = st.total + 999999;     // 溜达轨推迟：单走特技轨
      st.next_special_t = st.total + 1;
      tickCore(st, in, rng);
    };
    const char* expect[] = {"look", "yawn", "blep", "croak", "look"};
    for (const char* e : expect) { fireSpecial(); CHECK(st.state == e); }
    CHECK(st.last_events.size() == 3);
    CHECK(st.last_events[0] == "look" && st.last_events[1] == "croak" && st.last_events[2] == "blep");
  }

  // ② total ≥ next_special_t → 抽特殊动作并重排 next_special_t ∈ [1000,2250]；
  //    wander=true 时 total ≥ next_hop_t → startHop 并重排 ∈ [300,1000]；wander=false 不跳
  {
    // 2a 特技轨：到期 → look（u=0.5 首抽）dur 55；重排 total+1625（randi(1000,2250) u=0.5）
    SeqRng rng({0.5});
    PetState st = makeState(rng);
    TickInput in = farInput();
    in.homeRect = kHome;
    st.next_hop_t = st.total + 999999;
    st.next_special_t = st.total + 1;
    tickCore(st, in, rng);
    CHECK(st.state == "look");
    CHECK(st.dur == 55);
    CHECK(st.last_events.size() == 1 && st.last_events[0] == "look");
    CHECK(st.next_special_t - st.total == 1625);
    CHECK(st.next_hop_t - st.total == 999998);  // 未触发轨道不动
  }
  {
    // 2b 溜达轨：到期 → hop（startHop，L748）；重排 total+650（randi(300,1000) u=0.5）
    SeqRng rng({0.5});
    PetState st = makeState(rng);
    TickInput in = farInput();
    in.homeRect = kHome;
    st.next_special_t = st.total + 999999;
    st.next_hop_t = st.total + 1;
    tickCore(st, in, rng);
    CHECK(st.state == "hop");
    CHECK(!st.hop_intent.has_value());
    CHECK(st.next_hop_t - st.total == 650);
    CHECK(st.next_special_t - st.total == 999998);
  }
  {
    // 2c wander=false：到期不跳也不抽（else-if 链：hop 轨占满当帧），next_hop_t=total+250（L749）
    SeqRng rng({0.5});
    PetState st = makeState(rng);
    TickInput in = farInput();
    in.homeRect = kHome;
    st.wander = false;
    st.next_special_t = st.total + 1;
    st.next_hop_t = st.total + 1;
    tickCore(st, in, rng);
    CHECK(st.state == "idle");
    CHECK(st.next_hop_t - st.total == 250);
    CHECK(st.next_special_t - st.total == 0);   // 特技当帧被 else-if 挡住，维持到期
  }
  {
    // 2d 优先级：困 > 溜达 > 特技（L742/747/751 else-if 链）
    SeqRng rng({0.5});
    PetState st = makeState(rng);
    TickInput in = farInput();
    in.homeRect = kHome;
    st.awake_t = st.sleep_after;                // 本帧 awake_t+1 > sleep_after → 困
    st.next_hop_t = st.total + 1;
    st.next_special_t = st.total + 1;
    tickCore(st, in, rng);
    CHECK(st.state == "sleepy");
    CHECK(st.next_hop_t - st.total == 0);       // 双轨未被消耗（重排未发生）
    CHECK(st.next_special_t - st.total == 0);
  }
  {
    // 2e 溜达 > 特技：双到期只走 hop 轨（L747 先于 L751）
    SeqRng rng({0.5});
    PetState st = makeState(rng);
    TickInput in = farInput();
    in.homeRect = kHome;
    st.next_hop_t = st.total + 1;
    st.next_special_t = st.total + 1;
    tickCore(st, in, rng);
    CHECK(st.state == "hop");
    CHECK(st.next_special_t - st.total == 0);   // 特技轨未动
  }

  // ③ 菜单展开（TickInput.menuOpen=true）期间 hop/special/困睡三定时器全部暂停推进
  {
    SeqRng rng({0.5});
    PetState st = makeState(rng);
    st.awake_t = st.sleep_after;                // 困阈值本帧将过（awake_t 在闸门外照常 +1，L695）
    st.next_hop_t = st.total + 1;
    st.next_special_t = st.total + 1;
    const int hopDue = st.next_hop_t, spDue = st.next_special_t;
    TickInput in = farInput();
    in.menuOpen = true;
    in.homeRect = kHome;
    tickCore(st, in, rng);
    CHECK(st.state == "idle");                  // 三轨全被闸门拦下
    CHECK(st.awake_t == st.sleep_after + 1);    // 清醒计时照常累加（闸门外）
    tickCore(st, in, rng);
    CHECK(st.next_hop_t == hopDue && st.next_special_t == spDue); // 到期不重排（暂停推进）
    in.menuOpen = false;
    tickCore(st, in, rng);
    CHECK(st.state == "sleepy");                // 闸门恢复：优先走困轨
    CHECK(st.next_hop_t == hopDue && st.next_special_t == spDue);
  }

  // ④ 各动作 dur：croak 34 / yawn 42 / look 55 / blep 50 / blow 56（含气泡话术逐字：
  //    "哈~呜——"40 帧 / "嗯？"25 帧概率 0.4 / croak 池 ["呱呱！","呱~呱~","呱呱呱!!"]32 帧）
  {
    SeqRng rng({0.5});
    PetState st = makeState(rng);
    startCroak(st, rng);                        // L464-467
    CHECK(st.state == "croak" && st.ticks == 0);
    CHECK(st.dur == 34);
    CHECK(st.bubble_text == "呱~呱~" && st.bubble_left == 32); // pick 池 u=0.5 → idx1
    TickInput in = farInput();
    tickCore(st, in, rng);                      // 第 1 帧：气泡 -1、鼓胀公式
    CHECK(st.bubble_left == 31);
    CHECK(st.mouth == "o");                     // L806
    ACHECK(st.sw, 1 + 0.07 * std::sin(3.141592653589793 * (1.0 / 34.0))); // L804 k_=ticks/dur
    ACHECK(st.sh, 1 + 0.03 * std::sin(3.141592653589793 * (1.0 / 34.0)));
  }
  {
    SeqRng rng({0.5});
    PetState st = makeState(rng);
    startYawn(st, rng);                         // L483-486
    CHECK(st.state == "yawn" && st.dur == 42);
    CHECK(st.last_yawn == st.total);            // L484
    CHECK(st.bubble_text == "哈~呜——" && st.bubble_left == 40);
    TickInput in = farInput();
    tickCore(st, in, rng);
    CHECK(st.eyes == "closed" && st.mouth == "yawn");                       // L899
    ACHECK(st.sw, 1 + 0.05 * std::sin(3.141592653589793 * (1.0 / 42.0)));   // L901
    ACHECK(st.sh, 1 + 0.03 * std::sin(3.141592653589793 * (1.0 / 42.0)));
  }
  {
    SeqRng rng({0.5});
    PetState st = makeState(rng);
    startLook(st, rng);                         // L487-490
    CHECK(st.state == "look" && st.dur == 55);
    CHECK(st.bubble_text.empty());              // u=0.5 ≥ 0.4 → 不说
    st.facing = 1;
    TickInput in = farInput();
    for (int i = 0; i < 26; ++i) tickCore(st, in, rng); // ticks 1..26：不翻面
    CHECK(st.facing == 1 && st.state == "look");
    tickCore(st, in, rng);                      // ticks=27 → 翻面（L909）
    CHECK(st.facing == -1);
    tickCore(st, in, rng);                      // 只翻一次
    CHECK(st.facing == -1);
    for (int i = 0; i < 26; ++i) tickCore(st, in, rng); // ticks 29..54
    CHECK(st.state == "look");
    tickCore(st, in, rng);                      // ticks=55 ≥ 55 → toIdle（L910）
    CHECK(st.state == "idle");
  }
  {
    SeqRng rng({0.5, 0.5, 0.2});                // 第 3 个 u=0.2 < 0.4 → "嗯？"
    PetState st = makeState(rng);               // initState 消耗前 2 个
    startLook(st, rng);
    CHECK(st.bubble_text == "嗯？" && st.bubble_left == 25); // L489
  }
  {
    SeqRng rng({0.5});
    PetState st = makeState(rng);
    startBlep(st, rng);                         // L492
    CHECK(st.state == "blep" && st.dur == 50);
    TickInput in = farInput();
    tickCore(st, in, rng);                      // ticks=1
    CHECK(st.eyes == "open" && st.state == "blep"); // L926
    for (int i = 0; i < 49; ++i) tickCore(st, in, rng); // ticks 2..50：第 50 帧结算
    CHECK(st.state == "idle");
  }
  {
    SeqRng rng({0.5});
    PetState st = makeState(rng);
    startBlow(st, rng);                         // L493-496
    CHECK(st.state == "blow" && st.dur == 56);
    CHECK(st.bub.has_value());
    if (st.bub.has_value()) {
      CHECK(st.bub->t == 0);
      ACHECK(st.bub->x, 130.0 * 1.0 + 1.0 * 1.0);             // AX+1.0K = 131（L495）
      ACHECK(st.bub->y, (129.0 + 54.0) * 1.0 - 60.0 * 1.0);   // AY-60.0K = 123
    }
    TickInput in = farInput();
    tickCore(st, in, rng);                      // 第 1 帧：泡上浮
    CHECK(st.bub.has_value() && st.bub->t == 1);            // L932
    ACHECK(st.bub->y, 123.0 - 0.25);            // L933
    CHECK(st.mouth == "o");                     // L930
    ACHECK(st.ck, 1.12);
    for (int i = 0; i < 38; ++i) tickCore(st, in, rng);     // 第 2..39 帧
    CHECK(st.bub.has_value() && st.bub->t == 39);
    CHECK(st.drops.empty());
    tickCore(st, in, rng);                      // 第 40 帧：t≥40 → 破裂（L934）
    CHECK(st.drops.size() == 6);                // L935-939
    CHECK(st.bubble_text == "啪！" && st.bubble_left == 14); // L941
    CHECK(!st.bub.has_value());                 // L942
    if (st.drops.size() == 6) {
      ACHECK(st.drops[0].x, 131.0);
      ACHECK(st.drops[0].y, 113.0);             // 123 - 40*0.25
      CHECK(st.drops[0].life == 18);
      const double a2 = 0.5 * 6.283;
      ACHECK(st.drops[0].vx, std::cos(a2) * 2.25); // rand(1.5,3) u=0.5 → 2.25
      ACHECK(st.drops[0].vy, std::sin(a2) * 2.25);
    }
    CHECK(st.state == "blow");                  // dur 56 未满
  }
  {
    SeqRng rng({0.5});
    PetState st = makeState(rng);
    startHappy(st, rng);                        // L468-471
    CHECK(st.state == "happy" && st.dur == 18);
    CHECK(st.facing == 1);                      // u=0.5：非 <0.5 → 1
    TickInput in = farInput();
    tickCore(st, in, rng);                      // t_=1
    ACHECK(st.bob, -48.0 * std::sin(3.141592653589793 * (1.0 / 12.0))); // L794
    CHECK(st.eyes == "happy" && st.mouth == "big"); // L796
    ACHECK(st.sw, 0.98); ACHECK(st.sh, 1.02);
    tickCore(st, in, rng);                      // t_=2 → spawnHeart（L795）
    CHECK(st.hearts.size() == 1);
    if (st.hearts.size() == 1) {
      ACHECK(st.hearts[0].x, 130.0);            // AX + rand(-45,45)K u=0.5 → +0
      ACHECK(st.hearts[0].y, 183.0 - 120.0);    // AY-120K + rand(-10,10)K → +0
      ACHECK(st.hearts[0].vy, -1.8);            // -1.4-0.5*0.8（L545）
      CHECK(st.hearts[0].life == 24 && st.hearts[0].size == 16); // L546 pick([13,16,19]) u=0.5 → idx1
      CHECK(st.hearts[0].ch == "♥" && st.hearts[0].col == "#ff5f7a");
    }
    for (int i = 0; i < 6; ++i) tickCore(st, in, rng);  // t_=3..8
    CHECK(st.hearts.size() == 3);               // t=5/8 再各一颗
    for (int i = 0; i < 4; ++i) tickCore(st, in, rng);  // t_=9..12
    ACHECK(st.bob, -48.0 * std::sin(3.141592653589793)); // t_=12: tt=1 → sin(π)=0
    tickCore(st, in, rng);                      // t_=13：挤压段（L797-798）
    ACHECK(st.sw, 1.08); ACHECK(st.sh, 0.90);
    for (int i = 0; i < 4; ++i) tickCore(st, in, rng);  // t_=14..17
    CHECK(st.state == "happy");
    tickCore(st, in, rng);                      // t_=18 → toIdle（L799）
    CHECK(st.state == "idle");
  }

  // ⑤ celebrate：say(pick(DONE_LINES), 70)，dur 72，不做位移（对照 pet.html startCelebrate+注释）
  {
    SeqRng rng({0.5});
    PetState st = makeState(rng);
    const double fx0 = st.fx, fy0 = st.fy;
    startCelebrate(st, rng);                    // L508-511 + L533-535（话术取 startRandomCelebrate）
    CHECK(st.state == "celebrate");
    CHECK(st.dur == 72);                        // L509
    CHECK(st.bubble_text == "呱~这波稳了！" && st.bubble_left == 70); // pick u=0.5 → idx5（L519）
    TickInput in = farInput();
    tickCore(st, in, rng);                      // t_=1
    CHECK(st.eyes == "happy" && st.mouth == "big"); // L1007
    ACHECK(st.jx, 11.0 * std::sin(0.42));       // L1008
    ACHECK(st.bob, -16.0 * std::abs(std::sin(0.5))); // L1010
    tickCore(st, in, rng);                      // t_=2：t%6==2 → heart+note（L1011）
    CHECK(st.hearts.size() == 1 && st.notes.size() == 1);
    if (st.notes.size() == 1) {
      ACHECK(st.notes[0].x, 130.0);             // AX + rand(-30,30)K → +0（L1013）
      ACHECK(st.notes[0].y, 183.0 - 130.0);     // AY-130K
      ACHECK(st.notes[0].vx, 0.0);              // rand(-0.6,0.6) u=0.5 → 0（L1014）
      ACHECK(st.notes[0].vy, -1.2);
      CHECK(st.notes[0].life == 30 && st.notes[0].size == 16);
      CHECK(st.notes[0].ch == "♫");             // pick(["♪","♫"]) u=0.5 → idx1（L1015）
      CHECK(st.notes[0].col == "#ffb340");
    }
    for (int i = 0; i < 70; ++i) tickCore(st, in, rng); // t_=3..72
    CHECK(st.state == "idle");                  // L1023：满 72 → 清气泡 + toIdle
    CHECK(st.bubble_text.empty() && st.bubble_left == 0);
    ACHECK(st.fx, fx0); ACHECK(st.fy, fy0);     // 不做位移（简报⑤）
  }
  {
    // ⑤-b DONE_LINES 十句逐字（L514-25）：u=(i+0.5)/10 → pick 索引 i，遍历全部十条
    const char* lines[] = {
      "呱呱呱~任务搞定啦！", "呱！又干掉一个任务~", "呱呱~你真棒！", "呱~辛苦啦，歇会儿呗",
      "呱呱呱！！太厉害了！", "呱~这波稳了！", "呱呱~干得漂亮！", "呱~下一个是谁？",
      "呱呱！收工咯~", "呱~本呱看好你哦！"};
    for (int i = 0; i < 10; ++i) {
      SeqRng rng({(i + 0.5) / 10.0});
      PetState st = makeState(rng);             // initState 消耗同值两个，不影响后续
      startCelebrate(st, rng);
      CHECK(st.bubble_text == lines[i]);
      CHECK(st.bubble_left == 70);
      CHECK(st.dur == 72);
    }
  }
  {
    // ⑤-c 管道/宿主 celebrate 入口「只冒气泡」（终审 I-3：基线 L533-535 startRandomCelebrate
    // = say(pick(DONE_LINES),70)，不改状态不做动作——「动作会带动位移/状态变化打扰用户」）
    SeqRng rng({0.5});
    PetState st = makeState(rng);
    st.state = "idle";
    st.dur = 123; st.ticks = 7;                 // 标记值：验证 startRandomCelebrate 不碰动画字段
    startRandomCelebrate(st, rng);
    CHECK(st.state == "idle");                           // 不变为 celebrate
    CHECK(st.dur == 123 && st.ticks == 7);               // 无动画时长/帧重置
    CHECK(st.bubble_text == "呱~这波稳了！" && st.bubble_left == 70); // pick u=0.5 → idx5（L519）
    CHECK(st.hearts.empty() && st.notes.empty());        // 不追加庆祝粒子
  }

  // ⑥ runAction("hop"/"sleep")：菜单入口 → hopNow/startSleep；hop/drag 态 sleep 请求被忽略
  {
    SeqRng rng({0.5});
    PetState st = makeState(rng);
    runAction(st, rng, "hop", kHome);
    CHECK(st.state == "hop");                   // L530 hopNow → startHop()
    CHECK(!st.hop_intent.has_value());
  }
  {
    SeqRng rng({0.5});
    PetState st = makeState(rng);
    st.state = "drag"; st.ticks = 0;
    runAction(st, rng, "hop", kHome);
    CHECK(st.state == "drag");                  // L536 hopNow：drag 不跳
  }
  {
    SeqRng rng({0.5});
    PetState st = makeState(rng);
    runAction(st, rng, "sleep", kHome);
    CHECK(st.state == "sleep");                 // L531 startSleep
    CHECK(st.sleep_dur == 563);                 // randi(375,750) u=0.5
    CHECK(st.bubble_text == "Z z z" && st.bubble_left == 80); // L507
    CHECK(st.ticks == 0 && st.sleep_t == 0);
  }
  {
    SeqRng rng({0.5});
    PetState st = makeState(rng);
    st.state = "hop"; st.ticks = 10;
    runAction(st, rng, "sleep", kHome);
    CHECK(st.state == "hop");                   // L503：hop 态忽略
    st.state = "drag"; st.ticks = 0;
    runAction(st, rng, "sleep", kHome);
    CHECK(st.state == "drag");                  // L503：drag 态忽略
  }
  {
    // celebrate 入口 + 未启用动作 no-op（L550-555 dispatch：本版仅 croak/yawn/look/blep/blow/celebrate）
    SeqRng rng({0.5});
    PetState st = makeState(rng);
    runAction(st, rng, "celebrate", kHome);
    CHECK(st.state == "celebrate");
    CHECK(st.dur == 72);
    CHECK(st.bubble_text == "呱~这波稳了！" && st.bubble_left == 70);
    for (const char* a : {"sing", "hunt", "curious", "puff", "sneeze"}) {
      st.state = "idle"; st.ticks = 0;
      runAction(st, rng, a, kHome);
      CHECK(st.state == "idle");                // 未启用：dispatch 落空（基线 (m[a]||noop)()）
    }
  }

  // ⑦ 左键点击（grab 未移动）：showMain 信号置位 + state ∈ {idle,croak,land,startle} → startHappy(dur 18)
  {
    SeqRng rng({0.5});
    PetState st = makeState(rng);
    st.state = "croak"; st.ticks = 0; st.dur = 34;
    TickInput in = farInput(ClickKind::LeftBelly);
    tickCore(st, in, rng);
    CHECK(st.requestShowMain == true);          // L1302 host.showMain
    CHECK(st.state == "happy" && st.dur == 18); // croak ∈ L1303 集合
    CHECK(st.facing == 1);                      // u=0.5 → 非 <0.5 → 1
  }
  {
    SeqRng rng({0.5});
    PetState st = makeState(rng);
    st.state = "land"; st.ticks = 0; st.dur = 5;
    TickInput in = farInput(ClickKind::LeftBelly);
    tickCore(st, in, rng);
    CHECK(st.requestShowMain == true);
    CHECK(st.state == "happy");                 // land ∈ 集合
  }
  {
    SeqRng rng({0.5});
    PetState st = makeState(rng);
    st.state = "startle"; st.ticks = 0; st.dur = 18; st.dgx = 5; st.dgy = 2;
    TickInput in = farInput(ClickKind::LeftBelly);
    tickCore(st, in, rng);
    CHECK(st.state == "happy");                 // startle ∈ 集合（本帧先跑 startle 分支再处理点击）
  }
  {
    SeqRng rng({0.5});
    PetState st = makeState(rng);
    st.state = "yawn"; st.ticks = 0; st.dur = 42;
    TickInput in = farInput(ClickKind::LeftBelly);
    tickCore(st, in, rng);
    CHECK(st.requestShowMain == true);          // 唤回不受集合限制
    CHECK(st.state == "yawn");                  // yawn ∉ L1303 集合 → 不 happy
  }

  return g_fail == before;
}

// ── 原 test_model.cpp ──
// 任务 6 测试：frog_model 形状指令表（简报①-⑥断言）
// 本任务 = pet.html frogSvg(L1075-1128)/fxSvg(L1130-1227) 的逐行语法翻译，
// 坐标/颜色/半径逐字保留；测试只抽样钉住结构不变，不做全量快照。
// 抽样值全部按基准公式手算写死（K=1：AX=130、AY=183、S=0.9；管线 X=(m-100)*sx+tx, Y=(m-110)*sy+ty）。



namespace {

// 固定测量桩：记录调用参数并返回固定宽度（替代任务 10 的 DWrite measureText）
struct FakeMeasure : IMeasure {
  double width = 42.0;
  std::string lastText;
  double lastPx = 0;
  int calls = 0;
  double measureText(const std::string& text, double fontSizePx) override {
    ++calls;
    lastText = text;
    lastPx = fontSizePx;
    return width;
  }
};

int countKind(const Frame& f, ShapeCmd::Kind k) {
  int n = 0;
  for (const auto& c : f.cmds)
    if (c.kind == k) ++n;
  return n;
}

// float 字段（strokeW/opacity）容差断言：float 无法承载 1e-9 精度，放宽到 1e-6
#define ACHKF(a, b) \
  do { if (std::abs((double)(a) - (double)(b)) > 1e-6) { ++g_fail; std::printf("FAIL %s:%d %s != %s\n", __FILE__, __LINE__, #a, #b); } } while (0)

// 椭圆字段快捷断言（center/rx/ry/fill）
void checkEllipse(const ShapeCmd& c, double cx, double cy, double rx, double ry, uint32_t fill) {
  CHECK(c.kind == ShapeCmd::Kind::Ellipse);
  ACHECK(c.cx, cx); ACHECK(c.cy, cy); ACHECK(c.rx, rx); ACHECK(c.ry, ry);
  CHECK(c.fillArgb == fill);
}

} // namespace

bool test_model() {
  int before = g_fail;

  // ─── ① idle 帧指令结构：影子 1 + 身体 4 + 眼 2 组（open=每眼 3）+ 嘴 smile 1 + 腮红 2 + 腿脚 4 = 18 ───
  {
    FakeMeasure m;
    PetState st; // 默认 idle / eyes=open / mouth=smile / K=1
    Frame f = buildFrame(st, m);
    CHECK(f.cmds.size() == 18);
    CHECK(f.extraRects.empty());
    // 关键椭圆（身体 model 100,130 rx62 ry55 #7ccb5e → 场景 (130,129) 55.8/49.5）
    checkEllipse(f.cmds[3], 130.0, 129.0, 55.8, 49.5, 0xFF7CCB5E);
    // 影子 opacity 0.5（L1094 #0a1d13）
    ACHECK(f.cmds[0].opacity, 0.5);
    CHECK(f.cmds[0].fillArgb == 0xFF0A1D13);
    // 眼白描边随管线缩放：strokeW 3*0.9=2.7（L1080）
    ACHKF(f.cmds[5].strokeW, 2.7);
    CHECK(f.cmds[5].strokeArgb == 0xFF4A7A3A);
    // 左瞳孔 model(72,66,9) → (104.8,71.4) r8.1（L1081-1082 pogx/pogy=2）
    checkEllipse(f.cmds[6], 104.8, 71.4, 8.1, 8.1, 0xFF333333);
    // 左高光 model(73,62,3) → (105.7,67.8) r2.7
    checkEllipse(f.cmds[7], 105.7, 67.8, 2.7, 2.7, 0xFFFFFFFF);
    // 嘴 smile：QuadPath 描边（L1098）
    CHECK(f.cmds[11].kind == ShapeCmd::Kind::QuadPath);
    CHECK(f.cmds[11].fill == false && f.cmds[11].stroke == true);
    CHECK(f.cmds[11].strokeArgb == 0xFF4A7A3A);
    ACHKF(f.cmds[11].strokeW, 3.6);   // float 字段
    // QuadPath 约定：quads[0] = 隐式 moveTo 目标（零长退化段，起点 82,116 → 113.8,116.4）
    CHECK(f.cmds[11].quads.size() == 2);
    ACHECK(f.cmds[11].quads[0][0], 113.8); ACHECK(f.cmds[11].quads[0][1], 116.4);
    ACHECK(f.cmds[11].quads[0][2], 113.8); ACHECK(f.cmds[11].quads[0][3], 116.4);
    // 控制点 model(100,132) → (130,130.8)；终点 model(118,116) → (146.2,116.4)
    ACHECK(f.cmds[11].quads[1][0], 130.0); ACHECK(f.cmds[11].quads[1][1], 130.8);
    ACHECK(f.cmds[11].quads[1][2], 146.2); ACHECK(f.cmds[11].quads[1][3], 116.4);
    // 腮红 opacity .65（L1105-1106）
    ACHKF(f.cmds[12].opacity, 0.65);
    CHECK(f.cmds[12].fillArgb == 0xFFF4A8B0);
    // 腿脚默认 swing=0：rotate -20 / 20 / 0 / 0（L1107-1110）
    ACHECK(f.cmds[14].rotateDeg, -20.0); ACHECK(f.cmds[15].rotateDeg, 20.0);
    ACHECK(f.cmds[16].rotateDeg, 0.0);  ACHECK(f.cmds[17].rotateDeg, 0.0);
  }

  // ─── ② 变换管线抽样：tx = AX+dgx+jx，ty = AY+bob+dgy-72K；缩放 (S*sw, S*sh)，S=BASE_S*K ───
  {
    FakeMeasure m;
    PetState st;
    st.sw = 1.2; st.sh = 1.1; st.dgx = 5; st.jx = 2;
    // tx = 130+5+2 = 137；sx = 0.9*1.2 = 1.08；sy = 0.9*1.1 = 0.99；ty = 183-72 = 111
    // 身体中心 model(100,130) → (137, 20*0.99+111 = 130.8)；rx = 62*1.08 = 66.96；ry = 55*0.99 = 54.45
    Frame f = buildFrame(st, m);
    checkEllipse(f.cmds[3], 137.0, 130.8, 66.96, 54.45, 0xFF7CCB5E);
    // K=2：S = BASE_S*K = 1.8（pet.html L188），AX=260、AY=366、ty=366-144=222
    PetState st2;
    st2.k = 2.0;
    Frame f2 = buildFrame(st2, m);
    // 身体中心 → (260, 20*1.8+222 = 258)；rx = 62*1.8 = 111.6；ry = 99
    checkEllipse(f2.cmds[3], 260.0, 258.0, 111.6, 99.0, 0xFF7CCB5E);
  }

  // ─── ③ 眼睛 5 态（L1080-1093）───
  {
    FakeMeasure m;
    // wide：瞳孔 r12 → 10.8；高光 (px+3) → model(75,62,4) → (107.5,67.8) r3.6
    PetState st;
    st.eyes = "wide";
    Frame f = buildFrame(st, m);
    CHECK(f.cmds.size() == 18);
    checkEllipse(f.cmds[6], 104.8, 71.4, 10.8, 10.8, 0xFF333333);
    checkEllipse(f.cmds[7], 107.5, 67.8, 3.6, 3.6, 0xFFFFFFFF);
  }
  {
    // closed：每眼 = 眼白 + 1 段 QuadPath → 总 16 条指令，QuadPath 计 2（L1085）
    FakeMeasure m;
    PetState st;
    st.eyes = "closed";
    Frame f = buildFrame(st, m);
    CHECK(f.cmds.size() == 16);
    CHECK(countKind(f, ShapeCmd::Kind::QuadPath) == 3);   // 2 眼弧 + 1 smile 嘴
    const ShapeCmd& q = f.cmds[6];
    CHECK(q.stroke == true && q.fill == false);
    CHECK(q.strokeArgb == 0xFF4A7A3A);
    ACHKF(q.strokeW, 2.7);
    // 左眼 M(57,67) Q(70,74)(83,67) → 起点 (91.3,72.3)、控制 (103,78.6)、终点 (114.7,72.3)
    CHECK(q.quads.size() == 2);
    ACHECK(q.quads[0][0], 91.3); ACHECK(q.quads[0][1], 72.3);
    ACHECK(q.quads[1][0], 103.0); ACHECK(q.quads[1][1], 78.6);
    ACHECK(q.quads[1][2], 114.7); ACHECK(q.quads[1][3], 72.3);
  }
  {
    // happy：M(57,73) Q(70,57)(83,73)（L1087）
    FakeMeasure m;
    PetState st;
    st.eyes = "happy";
    Frame f = buildFrame(st, m);
    CHECK(countKind(f, ShapeCmd::Kind::QuadPath) == 3);   // 2 眼弧 + 1 smile 嘴
    const ShapeCmd& q = f.cmds[6];
    ACHECK(q.quads[1][0], 103.0); ACHECK(q.quads[1][1], 63.3);
    ACHECK(q.quads[1][2], 114.7); ACHECK(q.quads[1][3], 77.7);
  }
  {
    // dizzy：每眼 X = 2 条 Line → 共 4（L1089-1090）
    FakeMeasure m;
    PetState st;
    st.eyes = "dizzy";
    Frame f = buildFrame(st, m);
    CHECK(countKind(f, ShapeCmd::Kind::Line) == 4);
    const ShapeCmd& l = f.cmds[6];
    CHECK(l.stroke == true && l.fill == false);
    CHECK(l.strokeArgb == 0xFF333333);
    ACHKF(l.strokeW, 2.7);
    // 左眼第一笔 M(62,56) L(78,72) → (95.8,62.4)-(110.2,76.8)
    ACHECK(l.x1, 95.8); ACHECK(l.y1, 62.4); ACHECK(l.x2, 110.2); ACHECK(l.y2, 76.8);
  }

  // ─── ④ 嘴 5 态（L1098-1102）───
  {
    FakeMeasure m;
    // big：填充 QuadPath + Z 闭合（末段回起点）→ quads 3 段（L1099）
    PetState st;
    st.mouth = "big";
    Frame f = buildFrame(st, m);
    const ShapeCmd& q = f.cmds[11];
    CHECK(q.kind == ShapeCmd::Kind::QuadPath);
    CHECK(q.fill == true && q.stroke == false);
    CHECK(q.fillArgb == 0xFF3F6D33);
    CHECK(q.quads.size() == 3);
    ACHECK(q.quads[1][0], 130.0); ACHECK(q.quads[1][1], 135.3);   // 控制 model(100,137)
    ACHECK(q.quads[1][2], 146.2); ACHECK(q.quads[1][3], 117.3);   // 终点 model(118,117)
    ACHECK(q.quads[2][2], 113.8); ACHECK(q.quads[2][3], 117.3);   // Z 闭合回起点 model(82,117)
  }
  {
    // wavy：2 段贝塞尔 → quads 3 段（deg + 2）（L1101-1102）
    FakeMeasure m;
    PetState st;
    st.mouth = "wavy";
    Frame f = buildFrame(st, m);
    const ShapeCmd& q = f.cmds[11];
    CHECK(q.kind == ShapeCmd::Kind::QuadPath);
    CHECK(q.quads.size() == 3);
    ACHKF(q.strokeW, 2.7);
    // 段1 控制 model(94,115) → (124.6,115.5)、终点 model(100,119) → (130,119.1)
    ACHECK(q.quads[1][0], 124.6); ACHECK(q.quads[1][1], 115.5);
    ACHECK(q.quads[1][2], 130.0); ACHECK(q.quads[1][3], 119.1);
    // 段2 控制 model(106,123) → (135.4,122.7)、终点 model(112,119) → (140.8,119.1)
    ACHECK(q.quads[2][0], 135.4); ACHECK(q.quads[2][1], 122.7);
    ACHECK(q.quads[2][2], 140.8); ACHECK(q.quads[2][3], 119.1);
  }
  {
    // yawn：填充椭圆 model(100,124,12,15) → (130,123.6) 10.8/13.5（L1103）
    FakeMeasure m;
    PetState st;
    st.mouth = "yawn";
    Frame f = buildFrame(st, m);
    checkEllipse(f.cmds[11], 130.0, 123.6, 10.8, 13.5, 0xFF3F6D33);
    CHECK(f.cmds[11].stroke == false);
  }
  {
    // o 形：填充椭圆 model(100,122,7,9) → (130,121.8) 6.3/8.1（L1104）
    FakeMeasure m;
    PetState st;
    st.mouth = "o";
    Frame f = buildFrame(st, m);
    checkEllipse(f.cmds[11], 130.0, 121.8, 6.3, 8.1, 0xFF3F6D33);
  }

  // ─── ⑤ fx：吹泡泡 / 鼾泡 / 对话气泡（IMeasure）/ 舌头 ───
  {
    // 吹泡泡：bub={150,90,t=20} → rr=(3+19*min(20/40,1))*K = 12.5（L1166-1171）
    FakeMeasure m;
    PetState st;
    st.bub = Bubble{150.0, 90.0, 20};
    Frame f = buildFrame(st, m);
    CHECK(f.cmds.size() == 20);
    checkEllipse(f.cmds[18], 150.0, 90.0, 12.5, 12.5, 0x33BEE3FF);
    CHECK(f.cmds[18].stroke == true);
    CHECK(f.cmds[18].strokeArgb == 0xFF8EC9FF);
    ACHECK(f.cmds[18].strokeW, 2.0);
    // 高光 (x-0.35rr, y-0.35rr) r0.22rr → (145.625,85.625) r2.75 rgba(255,255,255,.5)
    checkEllipse(f.cmds[19], 145.625, 85.625, 2.75, 2.75, 0x80FFFFFF);
    // t=60 → min(1.5,1)=1 → rr=22（钳制）
    PetState st2;
    st2.bub = Bubble{150.0, 90.0, 60};
    Frame f2 = buildFrame(st2, m);
    ACHECK(f2.cmds[18].rx, 22.0);
  }
  {
    // 鼾泡 sleep：breath=sin(total*0.06)，total=0 → rr=(5+2)*K=7；中心 (136,110)（L1175-1181）
    FakeMeasure m;
    PetState st;
    st.state = "sleep";
    Frame f = buildFrame(st, m);
    CHECK(f.cmds.size() == 20);
    checkEllipse(f.cmds[18], 136.0, 110.0, 7.0, 7.0, 0x45BEE3FF);
    ACHECK(f.cmds[18].strokeW, 2.0);
    checkEllipse(f.cmds[19], 133.9, 107.9, 1.75, 1.75, 0x8CFFFFFF);
    // 呼吸抽样 total=15：sleep sin(0.9)=0.7833269… → rr=8.5666538；sleepy sin(1.5)=0.9974950… → rr=8.9949900
    PetState s15;
    s15.state = "sleep";
    s15.total = 15;
    ACHECK(buildFrame(s15, m).cmds[18].rx, 8.566653819254967);
    PetState y15;
    y15.state = "sleepy";
    y15.total = 15;
    ACHECK(buildFrame(y15, m).cmds[18].rx, 8.994989973208109);
  }
  {
    // 对话气泡：bubble_left>0 且有文本 → RoundRect+三角 QuadPath+Text 三指令（L1184-1192）
    FakeMeasure m;
    PetState st;
    st.bubble_left = 70;
    st.bubble_text = "呱呱！";
    st.facing = 1;
    Frame f = buildFrame(st, m);
    CHECK(f.cmds.size() == 21);
    CHECK(m.calls == 1);
    CHECK(m.lastText == "呱呱！"); ACHECK(m.lastPx, 14.67);   // px = max(10.67, 14.67*K)
    // tw=42：bx=138、by=40 → 圆角矩形 x0=105,y0=23,w=66,h=34,圆角 8K
    const ShapeCmd& r = f.cmds[18];
    CHECK(r.kind == ShapeCmd::Kind::RoundRect);
    ACHECK(r.x, 105.0); ACHECK(r.y, 23.0); ACHECK(r.w, 66.0); ACHECK(r.h, 34.0);
    ACHECK(r.rx2, 8.0); ACHECK(r.ry2, 8.0);
    CHECK(r.fillArgb == 0xFFFFFFFF);
    CHECK(r.strokeArgb == 0xFF8A8A8A);
    ACHECK(r.strokeW, 1.0);
    // 三角 M(122,55) L(130,69) L(138,55) Z → 4 段（deg + 3 直线段，直线段控制点=段起点）
    const ShapeCmd& tri = f.cmds[19];
    CHECK(tri.kind == ShapeCmd::Kind::QuadPath);
    CHECK(tri.quads.size() == 4);
    ACHECK(tri.quads[0][0], 122.0); ACHECK(tri.quads[0][1], 55.0);
    ACHECK(tri.quads[1][0], 122.0); ACHECK(tri.quads[1][1], 55.0);   // 直线段：控制=段起点
    ACHECK(tri.quads[1][2], 130.0); ACHECK(tri.quads[1][3], 69.0);
    ACHECK(tri.quads[2][2], 138.0); ACHECK(tri.quads[2][3], 55.0);
    ACHECK(tri.quads[3][2], 122.0); ACHECK(tri.quads[3][3], 55.0);   // Z 闭合
    // 文本：锚 (bx, by+px*0.36) = (138, 45.2812)，fontSize=14.67，#333333
    const ShapeCmd& t = f.cmds[20];
    CHECK(t.kind == ShapeCmd::Kind::Text);
    CHECK(t.text == "呱呱！");
    ACHECK(t.cx, 138.0); ACHECK(t.cy, 45.2812);
    ACHECK(t.fontSize, 14.67);
    CHECK(t.fillArgb == 0xFF333333);
  }
  {
    // 舌头 blep：line (130,123)-(135,143) + 圆尖 r5（L1140-1144；my 无 dgy、-60K）
    FakeMeasure m;
    PetState st;
    st.state = "blep";
    Frame f = buildFrame(st, m);
    CHECK(f.cmds.size() == 20);
    const ShapeCmd& l = f.cmds[18];
    CHECK(l.kind == ShapeCmd::Kind::Line);
    ACHECK(l.x1, 130.0); ACHECK(l.y1, 123.0); ACHECK(l.x2, 135.0); ACHECK(l.y2, 143.0);
    CHECK(l.strokeArgb == 0xFFFF8FA8);
    ACHECK(l.strokeW, 6.0);
    checkEllipse(f.cmds[19], 135.0, 143.0, 5.0, 5.0, 0xFFFF7A9C);
  }
  {
    // 舌头完整链：tongue={out,0.5,200,150} → tt=0.5，尖端 (165,134)（L1145-1156；my 含 dgy、-65K）
    FakeMeasure m;
    PetState st;
    st.tongue = Tongue{"out", 0.5, 200.0, 150.0};
    Frame f = buildFrame(st, m);
    const ShapeCmd& l = f.cmds[18];
    ACHECK(l.x1, 130.0); ACHECK(l.y1, 118.0); ACHECK(l.x2, 165.0); ACHECK(l.y2, 134.0);
    ACHECK(f.cmds[19].cx, 165.0); ACHECK(f.cmds[19].cy, 134.0);
    // phase=back：tt=1-0.8=0.2 → 尖端 (144,124.4)
    PetState st2;
    st2.tongue = Tongue{"back", 0.8, 200.0, 150.0};
    Frame f2 = buildFrame(st2, m);
    ACHECK(f2.cmds[18].x2, 144.0); ACHECK(f2.cmds[18].y2, 124.4);
  }

  // ─── ⑥ 腿脚摆动 + 粒子按 life ───
  {
    // swing=10：腿 rotate = ±20+10*0.5 = -15/25；脚 = swing = 10（L1095-1096, L1107-1110）
    FakeMeasure m;
    PetState st;
    st.swing = 10.0;
    Frame f = buildFrame(st, m);
    ACHECK(f.cmds[14].rotateDeg, -15.0); ACHECK(f.cmds[15].rotateDeg, 25.0);
    ACHECK(f.cmds[16].rotateDeg, 10.0);  ACHECK(f.cmds[17].rotateDeg, 10.0);
  }
  {
    // 音符：life>8 用 col，否则 #ffd9a0；fontSize = max(10.67, size*K*1.333)（L1194-1196）
    FakeMeasure m;
    PetState st;
    Particle n1;
    n1.x = 100; n1.y = 90; n1.life = 10; n1.size = 16; n1.ch = "\u266A"; n1.col = "#ff5f7a";
    Particle n2;
    n2.x = 120; n2.y = 80; n2.life = 5; n2.size = 13; n2.ch = "\u266B"; n2.col = "#ffb340";
    st.notes = {n1, n2};
    Frame f = buildFrame(st, m);
    CHECK(f.cmds.size() == 20);
    const ShapeCmd& t1 = f.cmds[18];
    CHECK(t1.kind == ShapeCmd::Kind::Text);
    CHECK(t1.text == "\u266A");
    CHECK(t1.fillArgb == 0xFFFF5F7A);
    ACHECK(t1.cx, 100.0); ACHECK(t1.cy, 90.0);
    ACHECK(t1.fontSize, 16 * 1.333);
    const ShapeCmd& t2 = f.cmds[19];
    CHECK(t2.fillArgb == 0xFFFFD9A0);   // life≤8 → 淡出色
    ACHECK(t2.fontSize, 13 * 1.333);
  }
  {
    // 爱心：life>8 用 col，否则 #ffb3c0（L1198-1200）
    FakeMeasure m;
    PetState st;
    Particle h1;
    h1.x = 150; h1.y = 60; h1.life = 24; h1.size = 19; h1.ch = "\u2665"; h1.col = "#ff5f7a";
    Particle h2;
    h2.x = 160; h2.y = 50; h2.life = 3; h2.size = 13; h2.ch = "\u2665";
    st.hearts = {h1, h2};
    Frame f = buildFrame(st, m);
    CHECK(f.cmds.size() == 20);
    CHECK(f.cmds[18].fillArgb == 0xFFFF5F7A);
    CHECK(f.cmds[19].fillArgb == 0xFFFFB3C0);
  }
  {
    // 水珠：r=2.6K opacity .78 fill rgb(150,205,255)；life≤0 过滤不产出（L583-586/L1203-1205 + tick L667-668）
    FakeMeasure m;
    PetState st;
    Particle d1;
    d1.x = 150; d1.y = 160; d1.life = 16;
    Particle d0;
    d0.x = 0; d0.y = 0; d0.life = 0;   // 已被 tick 过滤的粒子，渲染层兜底跳过
    st.drops = {d1, d0};
    Frame f = buildFrame(st, m);
    CHECK(f.cmds.size() == 19);
    const ShapeCmd& e = f.cmds[18];
    CHECK(e.kind == ShapeCmd::Kind::Ellipse);
    ACHECK(e.cx, 150.0); ACHECK(e.cy, 160.0); ACHECK(e.rx, 2.6); ACHECK(e.ry, 2.6);
    ACHKF(e.opacity, 0.78);
    CHECK(e.fillArgb == 0xFF96CDFF);
  }
  {
    // 晕星星：dizzy 态 3 颗八角星，total=0 → 第 0 颗中心 (178,43)，顶点 0 = (185,43)（L1207-1225）
    FakeMeasure m;
    PetState st;
    st.state = "dizzy";
    Frame f = buildFrame(st, m);
    CHECK(f.cmds.size() == 21);
    CHECK(countKind(f, ShapeCmd::Kind::QuadPath) == 4);   // 3 星 + 1 smile 嘴
    const ShapeCmd& star = f.cmds[18];
    CHECK(star.fillArgb == 0xFFFFCE54);
    CHECK(star.stroke == false);
    CHECK(star.quads.size() == 9);   // 起点（含顶点0）+ 顶点1..7 + Z 闭合
    ACHECK(star.quads[0][0], 185.0); ACHECK(star.quads[0][1], 43.0);
    // 顶点 1：a=π/4、r=2.8 → (178+2.8·cos(π/4), 43+2.8·sin(π/4))
    const double d = 2.8 * std::sqrt(0.5);
    ACHECK(star.quads[1][2], 178.0 + d);
    ACHECK(star.quads[1][3], 43.0 + d);
  }
  {
    // celebrate 态：粒子同样走 life 分流，celebrate 本身不追加指令（fxSvg 无 celebrate 段）
    FakeMeasure m;
    PetState st;
    st.state = "celebrate";
    Particle h;
    h.x = 140; h.y = 60; h.life = 30; h.size = 13; h.ch = "\u2665"; h.col = "#ff5f7a";
    st.hearts = {h};
    Frame f = buildFrame(st, m);
    CHECK(f.cmds.size() == 19);
    CHECK(f.cmds[18].kind == ShapeCmd::Kind::Text);
    CHECK(f.cmds[18].fillArgb == 0xFFFF5F7A);
  }

  return g_fail == before;
}

// ── 原 test_util.cpp ──
// 任务 2 测试：JSON 行编解码 + guagua_config.json 读写（容错回默认）
// 覆盖：① 协议消息 roundtrip（含反斜杠转义）② PetConfig roundtrip
//       ③ 容错（审查重点3）：不存在/半截/空/类型错 → 默认 PetConfig{}  ④ scale clamp [0.5,2.0]



namespace {
// 写 ASCII 临时文件（容错用例的输入；文件名固定，测试末尾删除）
void writeFile(const char* name, const char* content) {
  FILE* f = std::fopen(name, "wb");
  if (!f) return;
  std::fputs(content, f);
  std::fclose(f);
}
// 失败注入：模拟磁盘满写失败（契约同 writeAll：负责关闭句柄）
bool failingWrite(FILE* f, const std::string&) {
  if (f) std::fclose(f);
  return false;
}
} // namespace

bool test_json_and_config() {
  int before = g_fail;

  // ① JSON writer/parser roundtrip：{"cmd":"celebrate"}
  {
    auto s = jsonWrite({{"cmd", JsonVal("celebrate")}});
    CHECK(s == "{\"cmd\":\"celebrate\"}");
    auto p = jsonParse(s);
    CHECK(p.has_value() && p->count("cmd") == 1);
    if (p) CHECK(p->at("cmd").s == "celebrate");
  }
  // ① {"evt":"ready"}
  {
    auto s = jsonWrite({{"evt", JsonVal("ready")}});
    auto p = jsonParse(s);
    CHECK(p.has_value());
    if (p) CHECK(p->at("evt").s == "ready");
  }
  // ① {"cmd":"hello","config":"C:\\x\\guagua_config.json"}（含反斜杠转义）
  {
    auto s = jsonWrite({{"cmd", JsonVal("hello")}, {"config", JsonVal("C:\\x\\guagua_config.json")}});
    CHECK(s.find("\\\\") != std::string::npos); // 反斜杠被写成 \\ 转义
    auto p = jsonParse(s);
    CHECK(p.has_value());
    if (p) {
      CHECK(p->at("cmd").s == "hello");
      CHECK(p->at("config").s == "C:\\x\\guagua_config.json");
    }
    // parser 直接解析含 \\ 转义的字面串
    auto p2 = jsonParse(R"({"cmd":"hello","config":"C:\\x\\guagua_config.json"})");
    CHECK(p2.has_value());
    if (p2) CHECK(p2->at("config").s == "C:\\x\\guagua_config.json");
    // \n 基本转义
    auto p3 = jsonParse(R"({"a":"l1\nl2"})");
    CHECK(p3.has_value());
    if (p3) CHECK(p3->at("a").s == "l1\nl2");
  }
  // writer 数字格式锁定（%.17g 无损往返）
  {
    auto s = jsonWrite({{"d", JsonVal(1.25)}});
    CHECK(s == "{\"d\":1.25}");
  }
  // parser bool 与嵌套一层 map
  {
    auto pb = jsonParse(R"({"wander":false})");
    CHECK(pb.has_value());
    if (pb) CHECK(pb->at("wander").kind == JsonVal::Kind::Bool && pb->at("wander").b == false);
    auto pm = jsonParse(R"({"pos":{"x":100,"y":200}})");
    CHECK(pm.has_value());
    if (pm) {
      CHECK(pm->at("pos").kind == JsonVal::Kind::Map);
      CHECK(pm->at("pos").m.at("x").d == 100);
      CHECK(pm->at("pos").m.at("y").d == 200);
    }
  }
  // parser 容错：空串/半截/缺值 → nullopt；尾部空白合法
  {
    CHECK(!jsonParse("").has_value());
    CHECK(!jsonParse("{").has_value());
    CHECK(!jsonParse(R"({"a":})").has_value());
    auto trail = jsonParse(R"({"a":"b"}  )");
    CHECK(trail.has_value());
  }

  // ② PetConfig roundtrip：{scale:1.25, wander:false, pos:{x:100,y:200}}
  {
    PetConfig c; c.scale = 1.25; c.wander = false; c.pos = {100.0, 200.0};
    saveConfig(L"test_cfg_tmp.json", c);
    PetConfig r = loadConfig(L"test_cfg_tmp.json");
    ACHECK(r.scale, 1.25);
    CHECK(r.wander == false);
    ACHECK(r.pos.x, 100.0); ACHECK(r.pos.y, 200.0);
    std::remove("test_cfg_tmp.json");
  }

  // ③ 容错（审查重点3）：不存在/半截/空/类型错 → 静默回默认 PetConfig{}
  {
    PetConfig r = loadConfig(L"no_such_config_404.json"); // 文件不存在
    ACHECK(r.scale, 1.0); CHECK(r.wander == true); ACHECK(r.pos.x, 0.0); ACHECK(r.pos.y, 0.0);

    writeFile("cfg_bad_half.json", "{"); // 半截 JSON
    PetConfig r2 = loadConfig(L"cfg_bad_half.json");
    ACHECK(r2.scale, 1.0); CHECK(r2.wander == true); ACHECK(r2.pos.x, 0.0);
    std::remove("cfg_bad_half.json");

    writeFile("cfg_bad_empty.json", ""); // 空文件
    PetConfig r3 = loadConfig(L"cfg_bad_empty.json");
    ACHECK(r3.scale, 1.0);
    std::remove("cfg_bad_empty.json");

    writeFile("cfg_bad_type.json", "{\"scale\":\"abc\"}"); // 字段类型错
    PetConfig r4 = loadConfig(L"cfg_bad_type.json");
    ACHECK(r4.scale, 1.0); CHECK(r4.wander == true); ACHECK(r4.pos.x, 0.0);
    std::remove("cfg_bad_type.json");
  }

  // ④ scale clamp：{scale:9} → 2.0；{scale:-3} → 0.5；正常值原样读回
  {
    writeFile("cfg_hi.json", "{\"scale\":9}");
    ACHECK(loadConfig(L"cfg_hi.json").scale, 2.0);
    std::remove("cfg_hi.json");

    writeFile("cfg_lo.json", "{\"scale\":-3}");
    ACHECK(loadConfig(L"cfg_lo.json").scale, 0.5);
    std::remove("cfg_lo.json");

    writeFile("cfg_ok.json", "{\"scale\":1.5,\"wander\":false,\"pos\":{\"x\":3,\"y\":4}}");
    PetConfig r = loadConfig(L"cfg_ok.json");
    ACHECK(r.scale, 1.5); CHECK(r.wander == false); ACHECK(r.pos.x, 3.0); ACHECK(r.pos.y, 4.0);
    std::remove("cfg_ok.json");
  }

  // ⑤ 审查修复：写失败注入（磁盘满等）→ writeAll 返回 false；
  // saveConfig 据此删除临时文件且不 rename，保留旧好配置（防半截提交）
  {
    writeFile("cfg_ro.json", "keep");
    FILE* f = std::fopen("cfg_ro.json", "rb"); // 只读句柄：fwrite 必失败
    CHECK(f != nullptr);
    if (f) CHECK(!writeAll(f, "{\"x\":1}")); // 失败路径返回 false（上游不 rename）
    std::remove("cfg_ro.json");

    // 成功路径：内容完整写入
    FILE* f2 = std::fopen("cfg_ok_w.json", "wb");
    CHECK(f2 != nullptr);
    if (f2) CHECK(writeAll(f2, "{\"a\":1}"));
    {
      FILE* r2 = std::fopen("cfg_ok_w.json", "rb");
      char buf[16] = {};
      size_t n = r2 ? std::fread(buf, 1, sizeof buf - 1, r2) : 0;
      if (r2) std::fclose(r2);
      CHECK(n == 7 && std::string(buf, n) == "{\"a\":1}");
    }
    std::remove("cfg_ok_w.json");
  }

  // ⑥ saveConfig 失败路径（审查修复）：注入写失败 → 不 rename，旧配置保留，无 .tmp 残留
  {
    // 先写一份好配置
    PetConfig good; good.scale = 1.25; good.wander = false; good.pos = {100.0, 200.0};
    saveConfig(L"test_cfg_fail.json", good);

    // 注入写失败再"保存"一份新配置
    PetConfig bad; bad.scale = 2.0; bad.wander = true; bad.pos = {7.0, 8.0};
    saveConfigWith(L"test_cfg_fail.json", bad, failingWrite);

    // 旧好配置未被覆盖
    PetConfig r = loadConfig(L"test_cfg_fail.json");
    ACHECK(r.scale, 1.25); CHECK(r.wander == false); ACHECK(r.pos.x, 100.0); ACHECK(r.pos.y, 200.0);
    // 临时文件已删、未被提交
    FILE* t = std::fopen("test_cfg_fail.json.tmp", "rb");
    CHECK(t == nullptr);
    if (t) std::fclose(t);
    std::remove("test_cfg_fail.json");
  }

  // ⑦ 回归（任务10 冒烟实证）：Windows CRT rename 不覆盖已存在目标（MoveFile 无 REPLACE 标志），
  // 旧实现「首次写入成功、之后每次替换静默失败」→ 拖动位置记忆永远停在首次值。
  // 修复后：目标已存在时必须替换成功，且无 .tmp 残留。
  {
    PetConfig first; first.scale = 1.0; first.wander = true; first.pos = {960.0, 540.0};
    saveConfig(L"test_cfg_rep.json", first);           // 首次创建
    PetConfig second; second.scale = 1.5; second.wander = false; second.pos = {1050.0, 610.0};
    saveConfig(L"test_cfg_rep.json", second);          // 目标已存在 → 必须替换
    PetConfig r = loadConfig(L"test_cfg_rep.json");
    ACHECK(r.scale, 1.5); CHECK(r.wander == false); ACHECK(r.pos.x, 1050.0); ACHECK(r.pos.y, 610.0);
    FILE* t = std::fopen("test_cfg_rep.json.tmp", "rb");
    CHECK(t == nullptr);                                // 无 .tmp 残留
    if (t) std::fclose(t);
    std::remove("test_cfg_rep.json");
  }

  return g_fail == before;
}

// ─── 任务 7 测试：命中几何 hitAny ───
// 覆盖：① 椭圆精确判定：身体椭圆 (100,130,62,55) 内点 true / 外点 false（含 rotate 椭圆：腿脚）
//       ② QuadPath 用包围盒；Text 用测量宽×fontSize 高的矩形（注入 IMeasure）；RoundRect 气泡本体
//       ③ hitAny：菜单矩形（frame.extraRects）优先
//       ④ 边界案例：点恰在椭圆边界（±1e-9 容差内视为命中，宁可收鼠标不可穿走）
namespace {
// 文本测量桩：固定返回宽度 60（不依赖真实排版）
struct FixedMeasure : IMeasure {
  double measureText(const std::string&, double) override { return 60.0; }
};
ShapeCmd mkEllipse(double cx, double cy, double rx, double ry, double rot = 0) {
  ShapeCmd c;
  c.kind = ShapeCmd::Kind::Ellipse;
  c.cx = cx; c.cy = cy; c.rx = rx; c.ry = ry; c.rotateDeg = rot; c.fill = true;
  return c;
}
} // namespace

bool test_hit_geometry() {
  int before = g_fail;
  FixedMeasure measure;
  const double c20 = std::cos(20.0 * 3.14159265358979323846 / 180.0);
  const double s20 = std::sin(20.0 * 3.14159265358979323846 / 180.0);

  // ① 椭圆精确判定：身体椭圆 (100,130,62,55)（数值逐字 frog_model.cpp L1089）
  {
    Frame f; f.cmds.push_back(mkEllipse(100, 130, 62, 55));
    CHECK(hitAny(f, {100, 130}) == true);   // 中心内点
    CHECK(hitAny(f, {160, 130}) == true);   // 长轴内 (60/62)²=0.936
    CHECK(hitAny(f, {100, 80}) == true);    // 短轴内 (50/55)²=0.826
    CHECK(hitAny(f, {163, 130}) == false);  // 长轴外 (63/62)²=1.032
    CHECK(hitAny(f, {100, 74}) == false);   // 短轴外 (56/55)²=1.037
  }
  // ①b 旋转椭圆（腿脚 L1107-1110：rotateDeg=20）。SVG rotate(a)：x'=x·cos−y·sin，y'=x·sin+y·cos
  //    （y 向下系=屏幕顺时针），长轴端方向 = (cos a, sin a)。内点 (0.64) 锁定方向：
  //    若逆旋转写反（误取 R(+a)），该点会被算成 f≈1.11 → 误判 false。
  {
    Frame f; f.cmds.push_back(mkEllipse(138, 180, 20, 12, 20));
    CHECK(hitAny(f, {138 + 16 * c20, 180 + 16 * s20}) == true);   // 长轴端内 (16/20)²=0.64
    CHECK(hitAny(f, {138 - 10 * s20, 180 + 10 * c20}) == true);   // 短轴端内 (10/12)²=0.694
    CHECK(hitAny(f, {138 + 22 * c20, 180 + 22 * s20}) == false);  // 长轴端外 (22/20)²=1.21
  }
  // ② QuadPath 用包围盒（近似语义：盒内即命中，不判曲线本体）
  {
    ShapeCmd q;
    q.kind = ShapeCmd::Kind::QuadPath;
    q.quads = {{0, 0, 0, 0}, {0, 0, 15, 0}, {15, 0, 15, 10}, {15, 10, 0, 0}}; // 直线退化三角形，盒 [0,15]×[0,10]
    Frame f; f.cmds.push_back(q);
    CHECK(hitAny(f, {14.9, 9.9}) == true);  // 曲线外但包围盒内（认可包围盒近似）
    CHECK(hitAny(f, {7.5, 5}) == true);     // 形内
    CHECK(hitAny(f, {16, 5}) == false);     // 盒右外
    CHECK(hitAny(f, {-1e-4, 5}) == false);  // 盒左外
  }
  // ②b Text：测量宽 60 × fontSize 高 20 → x∈[20,80]，y∈[cy−0.8fs, cy+0.2fs]=[84,104]
  {
    ShapeCmd t;
    t.kind = ShapeCmd::Kind::Text;
    t.text = "hi"; t.cx = 50; t.cy = 100; t.fontSize = 20; t.fill = true;
    Frame f; f.cmds.push_back(t);
    CHECK(hitAny(f, {50, 95}, &measure) == true);    // 中心
    CHECK(hitAny(f, {79.5, 95}, &measure) == true);  // 宽度内
    CHECK(hitAny(f, {81, 95}, &measure) == false);   // 右溢出
    CHECK(hitAny(f, {50, 80}, &measure) == false);   // 上溢出（< 84）
    CHECK(hitAny(f, {50, 105}, &measure) == false);  // 下溢出（> 104）
    CHECK(hitAny(f, {50, 95}) == false);             // 未注入 IMeasure → Text 跳过（简报两参签名兼容）
  }
  // ②c RoundRect（对话气泡本体 L1186-1188）：矩形 + 四角圆角精查
  {
    ShapeCmd r;
    r.kind = ShapeCmd::Kind::RoundRect;
    r.x = 0; r.y = 0; r.w = 100; r.h = 40; r.rx2 = 10; r.ry2 = 10; r.fill = true;
    Frame f; f.cmds.push_back(r);
    CHECK(hitAny(f, {50, 20}, &measure) == true);   // 中心
    CHECK(hitAny(f, {1, 20}, &measure) == true);    // 直边（非角区）
    CHECK(hitAny(f, {4, 4}, &measure) == true);     // 圆角内 (6/10)²+(6/10)²=0.72
    CHECK(hitAny(f, {2, 2}, &measure) == false);    // 圆角外 (8/10)²+(8/10)²=1.28
    CHECK(hitAny(f, {-1, 20}, &measure) == false);  // 左外
    CHECK(hitAny(f, {50, 41}, &measure) == false);  // 下外
  }
  // ③ 菜单矩形（frame.extraRects，任务 8 注入）优先：无任何绘制形状也命中
  {
    Frame f;
    f.extraRects.push_back({100, 200, 50, 80}); // {l,r,t,b}
    CHECK(hitAny(f, {150, 60}) == true);
    CHECK(hitAny(f, {99, 60}) == false);
    CHECK(hitAny(f, {210, 60}) == false);
    f.cmds.push_back(mkEllipse(0, 0, 1, 1)); // 远处小椭圆：菜单矩形仍独立命中
    CHECK(hitAny(f, {150, 60}) == true);
  }
  // ④ 边界 ±1e-9 容差：恰在边界 / 边界外容差内 → 命中；容差外 → 不命中
  {
    Frame f; f.cmds.push_back(mkEllipse(100, 130, 62, 55));
    CHECK(hitAny(f, {162, 130}) == true);          // (62/62)²=1 恰在边界
    CHECK(hitAny(f, {162 + 3e-10, 130}) == true);  // 边界外 ~9.7e-12（容差内）
    CHECK(hitAny(f, {162.0001, 130}) == false);    // 边界外 ~3.2e-6（容差外）
  }
  // 空帧不命中
  CHECK(hitAny(Frame{}, {100, 130}) == false);

  return g_fail == before;
}

// ─── 任务 8 测试：右键菜单纯逻辑 MenuModel ───
// 基准：pet.html L103-130（结构/文案）、L1309-1456（行为）、L58-96（CSS）。
// 覆盖：① 结构与项序文案逐字 ② clamp「归属屏 ∩ 窗口」双 Rect ③ awayTicks 30 帧收起/回入清零
//       ④ 滑条映射往返误差 <0.5 ⑤ 菜单项 hitTest 返回 action id / 子菜单区域命中
namespace {
// 文本测量桩：固定返回宽 60（不依赖真实排版；几何期望值按此推导）
struct FixedMeasure60 : IMeasure {
  double measureText(const std::string&, double) override { return 60.0; }
};
} // namespace

bool test_menu_model() {
  int before = g_fail;
  FixedMeasure60 m;

  // FixedMeasure60 下的几何推导（CSS 常量见 menu_model.h）：
  //   项宽 = margin8 + pad14+60+pad26 = 108 → 主菜单 w = max(150, 108) + pad8 + border4 = 162
  //   （content-box：基准无 box-sizing，min-width 只约束内容宽，padding+border 叠加在外）
  //   项高 = margin4 + pad12 + 行高14.4 = 30.4；sep = 1+8 = 9
  //   主菜单 h = border4 + pad10 + 30.4 + sep9 + 30.4 = 83.8；菜单顶到首条目 = border2+pad5 = 7
  //   滑条行宽 = margin8 + padL8 + 60 + gap6 + 120 + gap6 + 60 + gap6 + max(60,34) + padR10 = 344
  //   子菜单 w = max(150, 344+8) + border4 = 356；滑条行高 = margin4 + padT4 + 拇指14 + padB6 = 28
  //   子菜单 h = border4 + pad10 + 滑条行28 + sep9 + 7项212.8 + sep9 + 溜达项30.4 = 303.2（终审 I-2：7 动作项）
  const double mainW = 162.0, mainH = 83.8, subW = 356.0, subH = 303.2, itemH = 30.4;

  // ① 结构与项序文案逐字（pet.html L103-130）
  {
    MenuModel mm(&m);
    CHECK(mm.mainCount() == 3);
    CHECK(mm.mainEntry(0).kind == MenuEntryKind::Item && std::strcmp(mm.mainEntry(0).label, "互动 ▸") == 0);
    CHECK(std::strcmp(mm.mainEntry(0).act, "interact") == 0);   // 主菜单保留 id（hover 展开入口）
    CHECK(mm.mainEntry(1).kind == MenuEntryKind::Sep);
    CHECK(mm.mainEntry(2).kind == MenuEntryKind::Item && std::strcmp(mm.mainEntry(2).label, "关闭桌面宠物") == 0);
    CHECK(std::strcmp(mm.mainEntry(2).act, "close") == 0);      // 主菜单保留 id（miClose listener）

    // 互动子菜单：滑条行 / sep / 7 动作项 / sep / 溜达开关（勾选态文案）
    // 设计 §菜单：动作项仅收录本版已实现状态（终审 I-2：白名单断言；未实现的
    // hunt/sing/puff/sneeze/curious 不得出现，后续补动作时在 menu_model 追加）
    CHECK(mm.subCount() == 11);
    CHECK(mm.subEntry(0).kind == MenuEntryKind::SizeRow);
    CHECK(mm.subEntry(1).kind == MenuEntryKind::Sep);
    static const char* const kActs[] = {"hop", "croak", "yawn", "look", "blep", "blow", "sleep"};
    static const char* const kLabels[] = {"跳一下", "呱一声！", "打哈欠", "左顾右盼", "吐舌头",
                                          "吹泡泡", "睡觉"};
    for (int i = 0; i < 7; ++i) {
      MenuEntry e = mm.subEntry(2 + i);
      CHECK(e.kind == MenuEntryKind::Item);
      CHECK(std::strcmp(e.act, kActs[i]) == 0);
      CHECK(std::strcmp(e.label, kLabels[i]) == 0);
    }
    // 白名单反断言：未实现的 5 个动作项不得出现在菜单里
    for (int i = 0; i < mm.subCount(); ++i) {
      MenuEntry e = mm.subEntry(i);
      if (e.kind != MenuEntryKind::Item) continue;
      const char* a = e.act;
      const bool dead = std::strcmp(a, "hunt") == 0 || std::strcmp(a, "sing") == 0 ||
                        std::strcmp(a, "puff") == 0 || std::strcmp(a, "sneeze") == 0 ||
                        std::strcmp(a, "curious") == 0;
      CHECK(!dead);
    }
    CHECK(mm.subEntry(9).kind == MenuEntryKind::Sep);
    CHECK(mm.subEntry(10).kind == MenuEntryKind::Item && std::strcmp(mm.subEntry(10).act, "wander") == 0);
    CHECK(std::strcmp(mm.wanderLabel(), "溜达：开") == 0);      // L539 勾选态文案（默认 wander=true）
    mm.setWander(false);
    CHECK(std::strcmp(mm.wanderLabel(), "溜达：关") == 0);
  }

  // ② clamp：菜单展开 clamp 到「归属屏 ∩ 窗口」（menuRoom/placeMenu L1357-1371）
  //    home={0,1920,0,1080}、win={100,660,50,710} → sr(窗口域)={-100,1820,-50,1030}
  const Rect home{0, 1920, 0, 1080};
  const Rect win{100, 660, 50, 710};
  {
    // ②-0 口径锁定：content-box——文本宽 0（min-width 生效）时菜单宽 = 150+pad8+border4 = 162
    struct ZeroMeasure : IMeasure {
      double measureText(const std::string&, double) override { return 0.0; }
    };
    ZeroMeasure z;
    MenuModel mmz(&z);
    mmz.layout({120, 60}, home, win);
    ACHECK(mmz.mainRect().r - mmz.mainRect().l, 162);
    MenuModel mm(&m);
    mm.layout({600, 700}, home, win);   // 屏幕域点击 → 窗口域 (500,650)：双向越界
    Rect r = mm.mainRect();
    // minL=4；maxL=max(4, min(560-162-4=394, 1820-162-4=1654))=394 → clamp(500)=394
    ACHECK(r.l, 394);
    // maxT=max(4, min(660-83.8-4=572.2, 1030-83.8-4=942.2))=572.2 → clamp(650)=572.2
    ACHECK(r.t, 572.2);
    CHECK(r.r <= 560 - 4 && r.b <= 660);          // 不出窗口
    CHECK(r.l >= 4 && r.t >= 4);                  // 不贴死窗口边（menuRoom 逐字）
    CHECK(std::abs((r.r - r.l) - mainW) < 1e-9 && std::abs((r.b - r.t) - mainH) < 1e-9);

    mm.layout({60, 40}, home, win);     // 窗口域 (-40,-10)：左上越界 → 顶到双约束下限
    r = mm.mainRect();
    ACHECK(r.l, 4); ACHECK(r.t, 4);
    CHECK(mm.isOpen() == true && mm.isSubOpen() == false);  // layout 即 showMainMenu：收起子菜单

    // 归属屏约束：窗口大部分在屏外（win.r 域 1860 > home.r 1920 之右缘情形由 ⑤ 翻转例覆盖）
    const Rect winOff{1600, 2160, 0, 660};        // 窗口跨屏右缘：sr={-1600,320,0,1080}
    mm.layout({1800, 500}, home, winOff);         // 窗口域 (200,500)
    r = mm.mainRect();
    // maxL=max(4, min(394, 320-162-4=154))=154 → 屏约束比窗口约束更紧
    ACHECK(r.l, 154);
  }

  // ③ awayTicks：光标离开累计 30 帧（kMenuAwayTicks）收起、回入清零（checkMenuDismiss L1325-1331）
  {
    MenuModel mm(&m);
    mm.layout({120, 60}, home, win);
    for (int i = 0; i < 29; ++i) mm.tick(false);   // 29 帧：仍开
    CHECK(mm.isOpen() == true);
    mm.tick(false);                                 // 第 30 帧：≥30 → hideMenus
    CHECK(mm.isOpen() == false);

    mm.layout({120, 60}, home, win);
    for (int i = 0; i < 10; ++i) mm.tick(false);   // 离开 10 帧
    mm.tick(true);                                  // 回入 → 清零
    for (int i = 0; i < 29; ++i) mm.tick(false);   // 重新累计 29 帧仍开
    CHECK(mm.isOpen() == true);
    mm.tick(false);                                 // 第 30 帧收起
    CHECK(mm.isOpen() == false);

    // 收起后不累计（L1326 !menuWinOpen → away 恒 0）：重新打开后必须再满 30 帧才收
    mm.layout({120, 60}, home, win);
    for (int i = 0; i < 29; ++i) mm.tick(false);
    CHECK(mm.isOpen() == true);
    mm.tick(true);                                  // 最后一刻回入
    CHECK(mm.isOpen() == true);
  }

  // ④ 滑条映射：pct = 50 + (x-trackL)/(trackR-trackL)*150 clamp[50,200]（sizeRange L1434-1439）
  {
    MenuModel mm(&m);
    mm.layout({120, 60}, home, win);   // 窗口域 (20,10)：mainRect={20,182,10,93.8}
    mm.setFromConfig(PetConfig{1.37, true, {}});  // scale→滑条值
    ACHECK(mm.sliderPct(), 137.0);
    mm.openSub();
    // 子菜单位置：rightRoom=1820-4-(182-2)=1636 ≥ 356 → 右侧展开：subL = mainR-2 = 180
    // maxL=max(4, min(200, 1460))=200 → 不 clamp；subT=clamp(10, 8, 652-303.2)=10
    Rect sr = mm.subRect();
    ACHECK(sr.l, 180); ACHECK(sr.t, 10);
    CHECK(std::abs((sr.r - sr.l) - subW) < 1e-9 && std::abs((sr.b - sr.t) - subH) < 1e-9);

    // 轨道：子菜单 x 起 180+border2+pad4=186（margin box）→ 内容起 190 → padL8 → lab 60
    // → gap6 → trackL=264，trackR=264+120=384
    Rect tr = mm.trackRect();
    ACHECK(tr.l, 264); ACHECK(tr.r, 384);
    ACHECK(mm.sliderPct(264), 50);
    ACHECK(mm.sliderPct(384), 200);
    ACHECK(mm.sliderPct(324), 125);              // 轨道中点 → 125
    ACHECK(mm.sliderPct(164), 50);               // 越左 clamp
    ACHECK(mm.sliderPct(484), 200);              // 越右 clamp
    // 往返误差 < 0.5（线性互逆 + 端点 clamp；sliderX 返回相对偏移，需 + trackL 得绝对 x）
    for (double p : {50.0, 63.7, 100.0, 137.3, 200.0}) {
      double back = mm.sliderPct(tr.l + mm.sliderX(p));
      CHECK(std::abs(back - p) < 0.5);
    }
    CHECK(std::abs(mm.sliderX(50.0) - 0.0) < 1e-9);      // 起点偏移 0
    CHECK(std::abs(mm.sliderX(200.0) - 120.0) < 1e-9);   // 终点偏移 = kTrackW
    CHECK(std::abs(mm.sliderX(125.0) - 60.0) < 1e-9);    // 中点偏移
    // 拖动写入 + 回写 config
    mm.setSliderPct(200); ACHECK(mm.sliderPct(), 200);
    mm.setSliderPct(30);  ACHECK(mm.sliderPct(), 50);    // 下越界 clamp
    mm.setSliderPct(150);
    PetConfig c{};
    mm.setToConfig(c);
    ACHECK(c.scale, 1.5);
  }

  // ⑤ 命中：菜单项 hitTest 返回 action id；子菜单区域命中优先；展开布局（右展开/翻转/上移）
  {
    MenuModel mm(&m);
    mm.layout({120, 60}, home, win);   // mainRect={20,182,10,93.8}
    Rect mr = mm.mainRect();
    double cx = (mr.l + mr.r) / 2;
    // 条目含 margin 区：entry0 y=[10+7, 10+7+30.4]=[17,47.4]；sep y=[47.4,56.4]；entry2 y=[56.4,86.8]
    MenuHitResult h = mm.hit({cx, 10 + 7 + itemH / 2});
    CHECK(h.kind == MenuHitResult::Kind::Interact);                       // 「互动 ▸」
    h = mm.hit({cx, 10 + 7 + itemH + 9 / 2.0});                          // sep y∈[47.4,56.4] 中心 51.9
    CHECK(h.kind == MenuHitResult::Kind::None);
    h = mm.hit({cx, 10 + 7 + itemH + 9 + itemH / 2});                    // entry2 y∈[56.4,86.8] 中心 71.6
    CHECK(h.kind == MenuHitResult::Kind::Close);
    h = mm.hit({cx, mr.b + 10});                                          // 菜单外
    CHECK(h.kind == MenuHitResult::Kind::None);

    mm.openSub();
    Rect sr = mm.subRect();                                               // {180,536,10,313.2}
    double sx = (sr.l + sr.r) / 2;
    h = mm.hit({sx, 10 + 7 + 28 / 2.0});                                 // entry0 滑条行 y∈[17,45] 中心 31
    CHECK(h.kind == MenuHitResult::Kind::SizeRow);
    h = mm.hit({sx, 10 + 7 + 28 + 9 / 2.0});                             // entry1 sep y∈[45,54] 中心 49.5
    CHECK(h.kind == MenuHitResult::Kind::None);
    // 动作项中心：entry2 起 y = 17+28+9 = 54，每项 30.4（act 与位置均由 ① 的项序保证）
    h = mm.hit({sx, 54 + itemH / 2});                                     // hop「跳一下」
    CHECK(h.kind == MenuHitResult::Kind::Act && std::strcmp(h.act, "hop") == 0);
    h = mm.hit({sx, 54 + 6 * itemH + itemH / 2});                         // entry8「睡觉」
    CHECK(h.kind == MenuHitResult::Kind::Act && std::strcmp(h.act, "sleep") == 0);
    h = mm.hit({sx, 54 + 7 * itemH + 9 + itemH / 2});                     // entry10「溜达：开」y∈[275.8,306.2]
    CHECK(h.kind == MenuHitResult::Kind::Act && std::strcmp(h.act, "wander") == 0);
    h = mm.hit({cx, 10 + 7 + itemH / 2});                                 // 子菜单开时主菜单仍命中
    CHECK(h.kind == MenuHitResult::Kind::Interact);
    h = mm.hit({cx, 400});                                                // 两菜单之外（窗口中部）
    CHECK(h.kind == MenuHitResult::Kind::None);

    // 右侧空间不足 → 翻到左侧（layoutSubMenu L1403-1404）：
    // win={1300,1860,0,660} → sr={-1300,620,0,1080}；点击窗口域 (400,100) → mainRect.l=394(clamp 394)
    // rightRoom=620-4-(556-2)=62 < 356 且 leftRoom>62 → left=394-356+2=40 → subL=40
    const Rect winR{1300, 1860, 0, 660};
    mm.layout({1700, 100}, home, winR);
    mm.openSub();
    Rect sr2 = mm.subRect();
    ACHECK(sr2.l, 40);
    ACHECK(sr2.r, 396);                                                   // 右缘 = 主菜单左缘+2（border 叠加）

    // 下方空间不足 → 整体上移贴 maxT（L1409-1410）：点击窗口域 (400,700) → 主菜单 t clamp 到 572.2
    // maxT=max(8, min(652, 1072))=652；realH=303.2 → subT=clamp(572.2, 8, 652-303.2)=348.8
    mm.layout({1700, 700}, home, winR);
    mm.openSub();
    Rect sr3 = mm.subRect();
    ACHECK(sr3.t, 348.8);
    ACHECK(sr3.b, 652);                                                   // 贴「屏幕底/窗口底」较靠上者
    ACHECK(mm.subMaxHeight(), 303.2 - 14);                                // L1411-1412 maxHeight（无滚动时）

    // hideMenus：全收 + away 清零（L1314-1320）
    mm.hide();
    CHECK(mm.isOpen() == false && mm.isSubOpen() == false);
    Rect z = mm.subRect();
    CHECK(z.l == 0 && z.r == 0 && z.t == 0 && z.b == 0);
  }

  return g_fail == before;
}

// ── 原 test_util_dpi.cpp ──
// 任务 10 测试：DPI 换算纯函数（注入假 DPI 表，不碰 Win32）
// 覆盖：① jsRound 复刻 JS Math.round（含 -0.5 边界）② dipToPhys/physToDip 往返
//       ③ dpiForPoint 按「该点所在屏」取 DPI（screenAt 语义：x∈[l,r] 命中，否则水平最近屏）
//       ④ 跨屏 DPI 差异下 roundtrip 保持一致（同一屏域内往返无损）



bool test_dpi_util() {
  int before = g_fail;

  // ① jsRound = floor(x+0.5)：复刻 JS Math.round（-0.5 → 0，与 llround(-0.5)=-1 区分）
  ACHECK(jsRound(2.5), 3.0);
  ACHECK(jsRound(-0.5), 0.0);   // JS Math.round(-0.5) === -0（账本裁定统一口径）
  ACHECK(jsRound(-1.5), -1.0);
  ACHECK(jsRound(0.4), 0.0);
  ACHECK(jsRound(-0.4), 0.0);
  ACHECK(jsRound(1.4999999), 1.0);
  ACHECK(jsRoundI(-0.5), 0);
  ACHECK(jsRoundI(55.6), 56);

  // ② dipToPhys / physToDip：线性换算 + 往返
  {
    // 96 DPI（100%）：1:1
    ACHECK(dipToPhys(560.0, 96), 560.0);
    ACHECK(physToDip(660.0, 96), 660.0);
    // 120 DPI（125%）
    ACHECK(dipToPhys(100.0, 120), 125.0);
    ACHECK(physToDip(125.0, 120), 100.0);
    // 144 DPI（150%）
    ACHECK(dipToPhys(100.0, 144), 150.0);
    ACHECK(physToDip(150.0, 144), 100.0);
    // 往返（3 档 DPI × 正负值）
    for (std::uint32_t dpi : {96u, 120u, 144u}) {
      for (double v : {0.0, 1.0, -55.5, 560.0, 660.0, 1e4}) {
        ACHECK(physToDip(dipToPhys(v, dpi), dpi), v);
        ACHECK(dipToPhys(physToDip(v, dpi), dpi), v);
      }
    }
  }

  // ③ 假 DPI 表：两块屏 + 分离布局（屏 0：DIP [0,1920]，96；屏 1：DIP [1920,3840]，144）
  {
    std::vector<ScreenDpi> screens;
    screens.push_back({{0.0, 1920.0, 0.0, 1040.0}, 96});
    screens.push_back({{1920.0, 3840.0, 0.0, 1080.0}, 144});

    // dpiForPoint：按「该点所在屏」取 DPI
    ACHECK(static_cast<double>(dpiForPoint(screens, {960.0, 500.0})), 96.0);    // 屏 0 内
    ACHECK(static_cast<double>(dpiForPoint(screens, {2500.0, 500.0})), 144.0);  // 屏 1 内
    ACHECK(static_cast<double>(dpiForPoint(screens, {1920.0, 100.0})), 96.0);   // 边界 x=1920：按 screenAt 顺序命中屏 0（x∈[l,r] 闭区间先扫）
    ACHECK(static_cast<double>(dpiForPoint(screens, {100.0, 5000.0})), 96.0);   // y 出屏：x 命中屏 0（screenAt 只按 x 判定，L254-262）
    // 不在任何屏 x 范围内 → 水平最近屏（screenAt 兜底分支）
    ACHECK(static_cast<double>(dpiForPoint(screens, {-100.0, 500.0})), 96.0);   // 左侧最近屏 0
    ACHECK(static_cast<double>(dpiForPoint(screens, {4000.0, 500.0})), 144.0);  // 右侧最近屏 1
    // 空表 → 96 兜底
    ACHECK(static_cast<double>(dpiForPoint({}, {100.0, 100.0})), 96.0);

    // screenAtX 直接断言（选屏语义与 pet.html L254-262 逐行对应）
    const ScreenDpi* s = screenAtX(screens, 2500.0);
    CHECK(s != nullptr && s->dpi == 144u);
    s = screenAtX(screens, 960.0);
    CHECK(s != nullptr && s->dpi == 96u);
    s = screenAtX(screens, -1e9);
    CHECK(s != nullptr && s->dpi == 96u);  // 远左 → 首屏兜底

    // ④ 跨屏 roundtrip：每屏各自 DPI 域内往返无损（窗口尺寸换算口径）
    for (const ScreenDpi& sc : screens) {
      double w = static_cast<double>(kWinMaxW), h = static_cast<double>(kWinMaxH);
      double pw = dipToPhys(w, sc.dpi), ph = dipToPhys(h, sc.dpi);
      ACHECK(physToDip(pw, sc.dpi), w);
      ACHECK(physToDip(ph, sc.dpi), h);
    }
  }

  // ⑤ 三屏假表 96/120/144 全覆盖（含副屏在左的负坐标布局）
  {
    std::vector<ScreenDpi> screens;
    screens.push_back({{-1200.0, 0.0, 0.0, 900.0}, 120});   // 副屏在左（l<0）
    screens.push_back({{0.0, 1920.0, 0.0, 1040.0}, 96});    // 主屏
    screens.push_back({{1920.0, 2880.0, 0.0, 720.0}, 144}); // 右侧竖屏
    ACHECK(static_cast<double>(dpiForPoint(screens, {-600.0, 100.0})), 120.0);
    ACHECK(static_cast<double>(dpiForPoint(screens, {1000.0, 100.0})), 96.0);
    ACHECK(static_cast<double>(dpiForPoint(screens, {2400.0, 100.0})), 144.0);
    ACHECK(static_cast<double>(dpiForPoint(screens, {-3000.0, 0.0})), 120.0);      // 远左最近屏 0
    ACHECK(static_cast<double>(dpiForPoint(screens, {5000.0, 0.0})), 144.0);       // 远右最近屏 2

    // 屏 0 中点换算抽查：DIP 坐标 -600 → 物理（120 DPI = ×1.25）
    ACHECK(dipToPhys(-600.0, 120), -750.0);
  }

  return g_fail == before;
}

// ── 原 test_pipe.cpp ──
// 管道协议编解码层测试（纯函数，不碰 Win32）：6 消息序列化/解码、未知消息容错、\n 分帧粘包
// 真管道 IO 连通性由任务 12 的 Node 回环集成测试覆盖

bool test_pipe() {
  using namespace pet;
  // ① host→pet 三消息序列化（\n 由 sendLine 补，编码层只产 JSON 行）
  CHECK(encodeHello("C:\\x\\guagua_config.json") == R"({"cmd":"hello","config":"C:\\x\\guagua_config.json"})");
  CHECK(encodeCelebrate() == R"({"cmd":"celebrate"})");
  CHECK(encodeShutdown() == R"({"cmd":"shutdown"})");
  // ② pet→host 三消息
  CHECK(encodeReady() == R"({"evt":"ready"})");
  CHECK(encodeShowMain() == R"({"evt":"show-main"})");
  CHECK(encodeClosed() == R"({"evt":"closed"})");

  // 6 行各自解码回正确 Kind（cmd 优先判定，hello 缺 config 容忍为空串）
  CHECK(decodeLine(R"({"cmd":"hello"})").kind == ProtoMsg::Kind::Hello);
  CHECK(decodeLine(R"({"cmd":"celebrate"})").kind == ProtoMsg::Kind::Celebrate);
  CHECK(decodeLine(R"({"cmd":"shutdown"})").kind == ProtoMsg::Kind::Shutdown);
  CHECK(decodeLine(R"({"evt":"ready"})").kind == ProtoMsg::Kind::Ready);
  CHECK(decodeLine(R"({"evt":"show-main"})").kind == ProtoMsg::Kind::ShowMain);
  CHECK(decodeLine(R"({"evt":"closed"})").kind == ProtoMsg::Kind::Closed);
  // hello 回环：config 路径含 Windows 反斜杠，写出转义、读回还原
  ProtoMsg h = decodeLine(encodeHello("C:\\x\\guagua_config.json"));
  CHECK(h.kind == ProtoMsg::Kind::Hello);
  CHECK(h.config == "C:\\x\\guagua_config.json");

  // ③ 未知 cmd/evt → 解析为 None 不崩溃（协议向前兼容；非法 JSON / 无 cmd·evt / 空行同路）
  CHECK(decodeLine(R"({"cmd":"unknown"})").kind == ProtoMsg::Kind::None);
  CHECK(decodeLine(R"({"evt":"bogus"})").kind == ProtoMsg::Kind::None);
  CHECK(decodeLine(R"({"foo":1})").kind == ProtoMsg::Kind::None);
  CHECK(decodeLine("garbage not json").kind == ProtoMsg::Kind::None);
  CHECK(decodeLine("").kind == ProtoMsg::Kind::None);

  // ④ 跨 \n 分帧：粘包一次拆多行
  {
    LineBuffer lb;
    auto got = lb.feed(R"({"evt":"ready"})" + std::string("\n") + R"({"evt":"closed"})" + "\n");
    CHECK(got.size() == 2);
    if (got.size() == 2) {
      CHECK(got[0] == R"({"evt":"ready"})");
      CHECK(got[1] == R"({"evt":"closed"})");
    }
  }
  // 半截行跨两次 feed（帧边界切断消息中段）
  {
    LineBuffer lb;
    CHECK(lb.feed(R"x({"evt":"show-ma)x").empty()); // 故意截断：raw string 需自定义分隔符避免 \")\" 提前终止
    auto got = lb.feed(std::string("in\"}") + "\n");
    CHECK(got.size() == 1);
    if (got.size() == 1) CHECK(got[0] == R"({"evt":"show-main"})");
  }
  // 尾部无 \n 残留，下一帧补齐后按序吐出
  {
    LineBuffer lb;
    auto got = lb.feed("abc\nre");
    CHECK(got.size() == 1);
    if (got.size() == 1) CHECK(got[0] == "abc");
    got = lb.feed("dy\nxyz"); // "re"+"dy" 凑齐一行，"xyz" 继续残留（无 \n 不吐）
    CHECK(got.size() == 1);
    if (got.size() == 1) CHECK(got[0] == "redy");
  }
  // 编解码 ↔ 行缓冲联合：粘包里的三行解码后逐条正确
  {
    LineBuffer lb;
    auto got = lb.feed(encodeShutdown() + "\n" + encodeShowMain() + "\n" + encodeReady() + "\n");
    CHECK(got.size() == 3);
    if (got.size() == 3) {
      CHECK(decodeLine(got[0]).kind == ProtoMsg::Kind::Shutdown);
      CHECK(decodeLine(got[1]).kind == ProtoMsg::Kind::ShowMain);
      CHECK(decodeLine(got[2]).kind == ProtoMsg::Kind::Ready);
    }
  }
  return true;
}
