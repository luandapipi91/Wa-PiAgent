// frog_render.cpp — 合并重构产物（纯机械合并）：原 frog_model.cpp + hit_test.cpp + menu_model.cpp
// 原样保序拼接；匿名 namespace 符号冲突处理：hit_test 段 kPi → kPi_hit；代码与注释逻辑零改动。
#include "src/frog_render.h"

// ── 原 frog_model.cpp ──
// frog_model.cpp — pet.html frogSvg(L1075-1128)/fxSvg(L1130-1227) 逐行翻译为 ShapeCmd 指令表。
// 颜色/坐标/半径/字号/透明度逐字保留（行号注释 = pet.html）；SVG 的 g 变换
// translate(tx,ty)·scale(S·sw,S·sh)·translate(-100,-110) 在生成时烘焙进指令坐标（场景域），
// 渲染器（任务 10 gfx_d2d）零变换。本层不碰 Win32/D2D。

#include <cmath>
#include <cstdlib>
#include <utility>

namespace pet {
namespace {

constexpr double kPi = 3.14159265358979323846;

// ─── 颜色常量（逐字，0xAARRGGBB）───
constexpr uint32_t kBodyGreen  = 0xFF7CCB5E; // #7ccb5e 身体（L1089）
constexpr uint32_t kBodyDark   = 0xFF2F6B45; // #2f6b45 下摆（L1091）
constexpr uint32_t kBodyMid    = 0xFF3C7D55; // #3c7d55 下摆高光（L1092）
constexpr uint32_t kBellyGreen = 0xFFD8F3C1; // #d8f3c1 肚皮（L1090）
constexpr uint32_t kLeafDark   = 0xFF4A7A3A; // #4a7a3a 眼眶/嘴描边（L1080 等）
constexpr uint32_t kInkDark    = 0xFF333333; // #333333 瞳孔/晕X/气泡文字（L1081 等）
constexpr uint32_t kCheekPink  = 0xFFF4A8B0; // #f4a8b0 腮红（L1105）
constexpr uint32_t kLegGreen   = 0xFF5AAB41; // #5aab41 腿脚（L1107）
constexpr uint32_t kShadowInk  = 0xFF0A1D13; // #0a1d13 影子（L1094）
constexpr uint32_t kMouthDark  = 0xFF3F6D33; // #3f6d33 嘴腔（L1099-1104）
constexpr uint32_t kPureWhite  = 0xFFFFFFFF; // #ffffff 眼白/瞳孔高光/气泡底
constexpr uint32_t kTonguePink = 0xFFFF8FA8; // #ff8fa8 舌头（L1142）
constexpr uint32_t kTongueTip  = 0xFFFF7A9C; // #ff7a9c 舌尖（L1143）
constexpr uint32_t kBubbleBlue = 0xFF8EC9FF; // #8ec9ff 泡泡描边（L1168 等）
constexpr uint32_t kBoxGray    = 0xFF8A8A8A; // #8a8a8a 气泡框描边（L1188）
constexpr uint32_t kStarGold   = 0xFFFFCE54; // #ffce54 晕星星（L1222）
constexpr uint32_t kNoteFade   = 0xFFFFD9A0; // #ffd9a0 音符淡出色（L1196）
constexpr uint32_t kHeartFade  = 0xFFFFB3C0; // #ffb3c0 爱心淡出色（L1200）
constexpr uint32_t kFlyDark    = 0xFF3A3A3A; // #3a3a3a 苍蝇体色（本版捕食系不做，fly 段留位）
constexpr uint32_t kDropFill   = 0xFF96CDFF; // rgb(150,205,255) 水珠（L1204）；opacity .78 单独存
// rgb(190,227,255)=#BEE3FF，fill-opacity 以 alpha 烘焙：0.2*255=51=0x33；0.27*255=68.85→69=0x45
constexpr uint32_t kBubFill    = 0x33BEE3FF; // 吹泡泡 fill-opacity .2（L1168）
constexpr uint32_t kBubHi      = 0x80FFFFFF; // rgba(255,255,255,.5)（L1170）
constexpr uint32_t kSnoreFill  = 0x45BEE3FF; // 鼾泡 fill-opacity .27（L1180）
constexpr uint32_t kSnoreHi    = 0x8CFFFFFF; // rgba(255,255,255,.55)（L1182）

// "#rrggbb" → 0xFFrrggbb（粒子 col 字符串转色值；异常输入回退不透明黑）
uint32_t hexToArgb(const std::string& col) {
  if (col.size() == 7 && col[0] == '#')
    return 0xFF000000u | static_cast<uint32_t>(std::strtoul(col.c_str() + 1, nullptr, 16));
  return 0xFF000000u;
}

// QuadPath 约定（与 ShapeCmd 注释一致）：quads[0] = {起点×4} 零长段（隐式 moveTo 目标）；
// 每段 {cpx,cpy,x,y}、段起点 = 前段终点；直线段控制点取段起点；Z 闭合 = 末段直线回起点。
class QuadPathBuilder {
public:
  explicit QuadPathBuilder(double startX, double startY) { q_.push_back({startX, startY, startX, startY}); }
  void quadTo(double cpx, double cpy, double x, double y) { q_.push_back({cpx, cpy, x, y}); }
  void lineTo(double x, double y) {                       // 直线：二次贝塞尔控制点=段起点 → 退化为直线
    const auto& p = q_.back();
    q_.push_back({p[2], p[3], x, y});
  }
  void closePath() { lineTo(q_[0][0], q_[0][1]); }        // 基准 Z
  std::vector<std::array<double, 4>> take() { return std::move(q_); }

private:
  std::vector<std::array<double, 4>> q_;
};

// 底层发射（场景域坐标；strokeW>0 才置 stroke，fillArgb 非 0 才置 fill）
ShapeCmd makeEllipse(double cx, double cy, double rx, double ry, uint32_t fillArgb,
                     float opacity, uint32_t strokeArgb, float strokeW, double rotateDeg = 0) {
  ShapeCmd c;
  c.kind = ShapeCmd::Kind::Ellipse;
  c.cx = cx; c.cy = cy; c.rx = rx; c.ry = ry; c.rotateDeg = rotateDeg;
  if (fillArgb != 0) { c.fill = true; c.fillArgb = fillArgb; }
  c.opacity = opacity;
  if (strokeW > 0.f) { c.stroke = true; c.strokeArgb = strokeArgb; c.strokeW = strokeW; }
  return c;
}

ShapeCmd makeLine(double x1, double y1, double x2, double y2, uint32_t strokeArgb, float strokeW) {
  ShapeCmd c;
  c.kind = ShapeCmd::Kind::Line;
  c.x1 = x1; c.y1 = y1; c.x2 = x2; c.y2 = y2;
  c.stroke = true; c.strokeArgb = strokeArgb; c.strokeW = strokeW;
  return c;
}

ShapeCmd makeQuad(std::vector<std::array<double, 4>> quads, uint32_t fillArgb,
                  uint32_t strokeArgb, float strokeW) {
  ShapeCmd c;
  c.kind = ShapeCmd::Kind::QuadPath;
  c.quads = std::move(quads);
  if (fillArgb != 0) { c.fill = true; c.fillArgb = fillArgb; }
  if (strokeW > 0.f) { c.stroke = true; c.strokeArgb = strokeArgb; c.strokeW = strokeW; }
  return c;
}

ShapeCmd makeText(const std::string& text, double x, double y, double fontSize, uint32_t fillArgb) {
  ShapeCmd c;
  c.kind = ShapeCmd::Kind::Text;
  c.text = text;
  c.cx = x; c.cy = y;          // cx = 水平居中锚点（text-anchor=middle）；cy = SVG 基线 y（坐标逐字）
  c.fontSize = fontSize;
  c.fill = true; c.fillArgb = fillArgb;
  return c;
}

} // namespace

Frame buildFrame(const PetState& st, IMeasure& measure) {
  Frame f;
  auto& cmds = f.cmds;

  // ─── 变换管线（L1121-1123）：translate(AX+dgx+jx, AY+bob+dgy-72K) · scale(S·sw, S·sh) · translate(-100,-110)
  //     S = BASE_S * K（L188）；身体组指令生成时烘焙，渲染器零变换
  const double s = kBaseS * st.k;
  const double sx = s * st.sw, sy = s * st.sh;
  const double tx = axOf(st) + st.dgx + st.jx;
  const double ty = ayOf(st) + st.bob + st.dgy - 72.0 * st.k;
  const auto X = [&](double x) { return (x - 100.0) * sx + tx; };
  const auto Y = [&](double y) { return (y - 110.0) * sy + ty; };
  // 描边随变换缩放（SVG 语义）；均匀缩放下精确，sw≠sh（拖动摆动）时取几何均值近似
  const float strokeScale = static_cast<float>(std::sqrt(sx * sy));

  // 模型域发射器（身体组：经管线变换）
  auto mEllipse = [&](double mx, double my, double mrx, double mry, uint32_t fillArgb,
                      float opacity = 1.f, uint32_t strokeArgb = 0, float strokeW = 0.f,
                      double rotateDeg = 0) {
    const float w = strokeW * strokeScale;
    cmds.push_back(makeEllipse(X(mx), Y(my), mrx * sx, mry * sy, fillArgb, opacity,
                               strokeArgb, w, rotateDeg));
  };
  auto mLine = [&](double mx1, double my1, double mx2, double my2, uint32_t strokeArgb, float strokeW) {
    cmds.push_back(makeLine(X(mx1), Y(my1), X(mx2), Y(my2), strokeArgb, strokeW * strokeScale));
  };
  auto mQuad = [&](std::vector<std::array<double, 4>> q, uint32_t fillArgb,
                   uint32_t strokeArgb, float strokeW) {
    std::vector<std::array<double, 4>> out;
    out.reserve(q.size());
    for (const auto& seg : q) out.push_back({X(seg[0]), Y(seg[1]), X(seg[2]), Y(seg[3])});
    cmds.push_back(makeQuad(std::move(out), fillArgb, strokeArgb, strokeW * strokeScale));
  };
  // 场景域发射器（fxSvg：基准不在 g 变换组内，坐标直出）
  auto sEllipse = [&](double cx, double cy, double rx, double ry, uint32_t fillArgb,
                      float opacity = 1.f, uint32_t strokeArgb = 0, float strokeW = 0.f) {
    cmds.push_back(makeEllipse(cx, cy, rx, ry, fillArgb, opacity, strokeArgb, strokeW));
  };
  auto sLine = [&](double x1, double y1, double x2, double y2, uint32_t strokeArgb, float strokeW) {
    cmds.push_back(makeLine(x1, y1, x2, y2, strokeArgb, strokeW));
  };
  auto sQuad = [&](std::vector<std::array<double, 4>> q, uint32_t fillArgb,
                   uint32_t strokeArgb, float strokeW) {
    cmds.push_back(makeQuad(std::move(q), fillArgb, strokeArgb, strokeW));
  };

  // ─── frogSvg（L1075-1128）───
  // 影子（L1094）
  mEllipse(100, 188, 76, 10, kShadowInk, 0.5f);
  // 下摆两层（L1091-1092）→ 身体/肚皮（L1089-1090），顺序逐字
  mEllipse(100, 182, 72, 13, kBodyDark);
  mEllipse(100, 181, 60, 8, kBodyMid);
  mEllipse(100, 130, 62, 55, kBodyGreen);
  mEllipse(100, 150, 42, 32, kBellyGreen);
  // 眼睛 5 态（L1079-1093）
  for (const double ex : {70.0, 130.0}) {
    mEllipse(ex, 64, 22, 22, kPureWhite, 1.f, kLeafDark, 3.f);   // 眼白 L1080
    const double px = ex + st.pogx, py = 64 + st.pogy;
    if (st.eyes == "open") {                                     // L1081-1083
      mEllipse(px, py, 9, 9, kInkDark);
      mEllipse(px + 1, 60 + st.pogy, 3, 3, kPureWhite);
    } else if (st.eyes == "wide") {                              // L1084-1086
      mEllipse(px, py, 12, 12, kInkDark);
      mEllipse(px + 3, 60 + st.pogy, 4, 4, kPureWhite);
    } else if (st.eyes == "closed") {                            // L1087
      QuadPathBuilder b(ex - 13, 67);
      b.quadTo(ex, 74, ex + 13, 67);
      mQuad(b.take(), 0, kLeafDark, 3.f);
    } else if (st.eyes == "happy") {                             // L1088-1089
      QuadPathBuilder b(ex - 13, 73);
      b.quadTo(ex, 57, ex + 13, 73);
      mQuad(b.take(), 0, kLeafDark, 3.f);
    } else {                                                     // dizzy（L1090-1091）
      mLine(ex - 8, 56, ex + 8, 72, kInkDark, 3.f);
      mLine(ex + 8, 56, ex - 8, 72, kInkDark, 3.f);
    }
  }
  // 嘴 5 态（L1097-1104）
  if (st.mouth == "smile") {                                     // L1098
    QuadPathBuilder b(82, 116);
    b.quadTo(100, 132, 118, 116);
    mQuad(b.take(), 0, kLeafDark, 4.f);
  } else if (st.mouth == "big") {                                // L1099（Z 闭合）
    QuadPathBuilder b(82, 117);
    b.quadTo(100, 137, 118, 117);
    b.closePath();
    mQuad(b.take(), kMouthDark, 0, 0.f);
  } else if (st.mouth == "wavy") {                               // L1100-1102
    QuadPathBuilder b(88, 119);
    b.quadTo(94, 115, 100, 119);
    b.quadTo(106, 123, 112, 119);
    mQuad(b.take(), 0, kLeafDark, 3.f);
  } else if (st.mouth == "yawn") {                               // L1103
    mEllipse(100, 124, 12, 15, kMouthDark);
  } else {                                                       // o 形（L1104）
    mEllipse(100, 122, 7, 9, kMouthDark);
  }
  // 腮红（L1105-1106）
  mEllipse(56, 110, 11 * st.ck, 8 * st.ck, kCheekPink, 0.65f);
  mEllipse(144, 110, 11 * st.ck, 8 * st.ck, kCheekPink, 0.65f);
  // 腿脚（L1095-1096 + L1107-1111）：rotate = ±20+swing*0.5 / swing，角度逐字
  const double sa = -20 + st.swing * 0.5;
  const double sb = 20 + st.swing * 0.5;
  mEllipse(62, 180, 20, 12, kLegGreen, 1.f, 0, 0.f, sa);
  mEllipse(138, 180, 20, 12, kLegGreen, 1.f, 0, 0.f, sb);
  mEllipse(72, 192, 24, 9, kLegGreen, 1.f, 0, 0.f, st.swing);
  mEllipse(128, 192, 24, 9, kLegGreen, 1.f, 0, 0.f, st.swing);

  // ─── fxSvg（L1133-1227，场景域）───
  // 舌头：blep（L1136-1144）/ 捕食链完整态（L1145-1156，hunt 未启用时仅 blep 路径可达）
  if (st.state == "blep") {
    const double mx = axOf(st) + st.dgx + st.jx, my = ayOf(st) + st.bob - 60.0 * st.k;
    const double txp = mx + 5.0 * st.k, typ = my + 20.0 * st.k;
    sLine(mx, my, txp, typ, kTonguePink, static_cast<float>(6.0 * st.k));
    sEllipse(txp, typ, 5.0 * st.k, 5.0 * st.k, kTongueTip);
  } else if (st.tongue) {
    const Tongue& t = *st.tongue;
    const double mx = axOf(st) + st.dgx + st.jx, my = ayOf(st) + st.bob + st.dgy - 65.0 * st.k;
    double tt = std::min(t.t, 1.0);
    if (t.phase == "back") tt = 1 - tt;
    const double tipx = mx + (t.tx - mx) * tt, tipy = my + (t.ty - my) * tt;
    sLine(mx, my, tipx, tipy, kTonguePink, static_cast<float>(6.0 * st.k));
    sEllipse(tipx, tipy, 5.0 * st.k, 5.0 * st.k, kTongueTip);
  }
  // 苍蝇（L1158-1164 st.fly 段）：本版捕食系不做（hunt ∈ 未启用子集），整段跳过留位。
  // 启用时在此补 4 椭圆：翅×2 rgb(210,230,255) opacity .63、体 #3a3a3a、头（kFlyDark 已留）。
  // 吹泡泡（L1166-1171）
  if (st.bub) {
    const Bubble& b = *st.bub;
    const double rr = (3.0 + 19.0 * std::min(b.t / 40.0, 1.0)) * st.k;
    sEllipse(b.x, b.y, rr, rr, kBubFill, 1.f, kBubbleBlue, 2.f);
    sEllipse(b.x - rr * 0.35, b.y - rr * 0.35, rr * 0.22, rr * 0.22, kBubHi);
  }
  // 鼾泡（L1174-1182）
  if (st.state == "sleepy" || st.state == "sleep") {
    const double breath = std::sin(st.total * (st.state == "sleepy" ? 0.10 : 0.06));
    const double rr = (5.0 + 4.0 * (breath * 0.5 + 0.5)) * st.k;
    const double nx = axOf(st) + st.dgx + st.jx + 6.0 * st.k;
    const double ny = ayOf(st) + st.bob + st.dgy - 73.0 * st.k;
    sEllipse(nx, ny, rr, rr, kSnoreFill, 1.f, kBubbleBlue, 2.f);
    sEllipse(nx - rr * 0.3, ny - rr * 0.3, rr * 0.25, rr * 0.25, kSnoreHi);
  }
  // 对话气泡（L1184-1192）
  if (st.bubble_left > 0 && !st.bubble_text.empty()) {
    const double px = std::max(10.67, 14.67 * st.k);
    const double tw = measure.measureText(st.bubble_text, px);
    const double bx = axOf(st) + st.facing * 8.0 * st.k, by = 40.0 * st.k;
    const double x0 = bx - tw / 2 - 12.0 * st.k, y0 = by - 17.0 * st.k;
    const double x1 = bx + tw / 2 + 12.0 * st.k, y1 = by + 17.0 * st.k;
    ShapeCmd r;
    r.kind = ShapeCmd::Kind::RoundRect;
    r.x = x0; r.y = y0; r.w = x1 - x0; r.h = y1 - y0; r.rx2 = 8.0 * st.k; r.ry2 = 8.0 * st.k;
    r.fill = true; r.fillArgb = kPureWhite;
    r.stroke = true; r.strokeArgb = kBoxGray; r.strokeW = 1.f;
    cmds.push_back(r);
    // 三角（L1189）：M(AX-8K, y1-2) L(AX, y1+12K) L(AX+8K, y1-2) Z（直线段 + linejoin round 由渲染器负责）
    QuadPathBuilder tri(axOf(st) - 8.0 * st.k, y1 - 2.0);
    tri.lineTo(axOf(st), y1 + 12.0 * st.k);
    tri.lineTo(axOf(st) + 8.0 * st.k, y1 - 2.0);
    tri.closePath();
    sQuad(tri.take(), kPureWhite, kBoxGray, 1.f);
    // 文本（L1190）：bold/微软雅黑由任务 10 渲染器字体选择承担；y = by + px*0.36（SVG 基线 y 逐字）
    cmds.push_back(makeText(st.bubble_text, bx, by + px * 0.36, px, kInkDark));
  }
  // 音符（L1194-1196）
  for (const auto& n : st.notes) {
    if (n.life <= 0) continue;   // tick 已过滤（L666），渲染层兜底
    cmds.push_back(makeText(n.ch, n.x, n.y, std::max(10.67, n.size * st.k * 1.333),
                            n.life > 8 ? hexToArgb(n.col) : kNoteFade));
  }
  // 爱心（L1198-1200）
  for (const auto& h : st.hearts) {
    if (h.life <= 0) continue;   // tick 已过滤（L664），渲染层兜底
    cmds.push_back(makeText(h.ch, h.x, h.y, std::max(10.67, h.size * st.k * 1.333),
                            h.life > 8 ? hexToArgb(h.col) : kHeartFade));
  }
  // 水珠（L1203-1205）
  for (const auto& d : st.drops) {
    if (d.life <= 0) continue;   // tick 已过滤（L668），渲染层兜底
    sEllipse(d.x, d.y, 2.6 * st.k, 2.6 * st.k, kDropFill, 0.78f);
  }
  // 晕星星（L1207-1225）：3 颗八角星（顶点半径 7K/2.8K 交替），fill #ffce54
  if (st.state == "dizzy") {
    for (int i = 0; i < 3; i++) {
      const double ang = st.total * 0.12 + i * 2.094;
      const double cx = axOf(st) + 48.0 * st.k * std::cos(ang);
      const double cy = (ayOf(st) - 140.0 * st.k) + 12.0 * st.k * std::sin(ang);
      double px2[8], py2[8];
      for (int k = 0; k < 8; k++) {
        const double a = k * kPi / 4.0;
        const double rr = (k % 2 == 0 ? 7 : 2.8) * st.k;
        px2[k] = cx + rr * std::cos(a);
        py2[k] = cy + rr * std::sin(a);
      }
      QuadPathBuilder star(px2[0], py2[0]);
      for (int k = 1; k < 8; k++) star.lineTo(px2[k], py2[k]);
      star.closePath();
      sQuad(star.take(), kStarGold, 0, 0.f);
    }
  }

  return f;
}

} // namespace pet

// ── 原 hit_test.cpp ──
// hit_test.cpp — 命中几何实现。坐标均为场景域（frog_model 生成时已烘焙 g 变换，零变换消费）。
// 判定顺序：菜单矩形（frame.extraRects，任务 8 注入）优先 → 逐形状判定。
// 边界一律带 ±1e-9 容差（宁可收鼠标不可穿走：穿透卡死比误收更伤用户）。

#include <algorithm>
#include <cmath>

namespace pet {
namespace {

constexpr double kPi_hit = 3.14159265358979323846;
constexpr double kHitEps = 1e-9; // 边界容差

bool ptInRect(double l, double r, double t, double b, const Vec2& p) {
  return p.x >= l - kHitEps && p.x <= r + kHitEps && p.y >= t - kHitEps && p.y <= b + kHitEps;
}

// 椭圆精确判定（含 rotateDeg 旋转，腿脚 L1107-1110）。方向推导（与 SVG rotate 一致）：
// SVG transform rotate(a) 的矩阵作用为 x' = x·cos a − y·sin a；y' = x·sin a + y·cos a。
// 本项目 D2D 场景域 y 向下，(1,0) 旋到 (cos a, sin a)（a>0 时向下偏转）= 屏幕顺时针，
// 与"rotateDeg 顺时针"约定一致；frog_model 直接传 SVG 角度，无需换向。
// 判定：将点相对椭圆中心的偏移做逆旋转 R(−a) 回局部系，再判标准式：
//   x_l = dx·cos a + dy·sin a；y_l = −dx·sin a + dy·cos a；(x_l/rx)² + (y_l/ry)² ≤ 1
// 互逆验证：局部长轴端 (rx,0) 经正变换到全局后代回得 x_l=rx、y_l=0 → f=1 边界命中 ✓。
// 切勿按 y 向上数学系的"顺时针"直觉取转置矩阵——那是 rotate(−a)，腿脚 swing≠0 时
// 命中区会镜像错位（测试 test_hit_geometry ①b 的长轴端内点专门锁定此方向）。
bool ptInEllipse(const ShapeCmd& c, const Vec2& p) {
  if (c.rx <= 0 || c.ry <= 0) return false; // 退化形状不命中
  const double dx = p.x - c.cx, dy = p.y - c.cy;
  double xl = dx, yl = dy;
  if (c.rotateDeg != 0) {
    const double a = c.rotateDeg * (kPi_hit / 180.0);
    const double ca = std::cos(a), sa = std::sin(a);
    xl = dx * ca + dy * sa;
    yl = -dx * sa + dy * ca;
  }
  const double nx = xl / c.rx, ny = yl / c.ry;
  return nx * nx + ny * ny <= 1.0 + kHitEps;
}

// QuadPath：包围盒近似。二次贝塞尔曲线必在控制点凸包内 → 控制点+端点的包围盒必覆盖
// 曲线（quads[0] 零长段含起点，逐段扫 {cpx,cpy} 与 {x,y} 即得全路径包围盒）。
// 不判曲线本体：桌宠命中只需"点了附近别穿透"，简报认可包围盒近似。
bool ptInQuadBBox(const ShapeCmd& c, const Vec2& p) {
  if (c.quads.empty()) return false;
  double l = c.quads[0][0], r = l, t = c.quads[0][1], b = t;
  for (const auto& seg : c.quads) {
    l = std::min({l, seg[0], seg[2]});
    r = std::max({r, seg[0], seg[2]});
    t = std::min({t, seg[1], seg[3]});
    b = std::max({b, seg[1], seg[3]});
  }
  return ptInRect(l, r, t, b, p);
}

// Text：测量宽 × fontSize 高的矩形。cx = 水平居中锚点（text-anchor=middle）；
// cy = SVG 基线 y → 上取 0.8fs（近似 ascent）、下取 0.2fs（近似 descent），
// 命中判定不需要精确排版指标。
bool ptInTextBox(const ShapeCmd& c, const Vec2& p, IMeasure& measure) {
  if (c.fontSize <= 0) return false;
  const double half = measure.measureText(c.text, c.fontSize) / 2;
  return ptInRect(c.cx - half, c.cx + half, c.cy - 0.8 * c.fontSize, c.cy + 0.2 * c.fontSize, p);
}

// RoundRect（对话气泡本体 L1186-1188）：矩形内 + 四角椭圆角精查。
// qx/qy 为点超出内缩矩形（四角圆心围成）的量，仅在角区（qx>0 且 qy>0）需判角椭圆。
bool ptInRoundRect(const ShapeCmd& c, const Vec2& p) {
  if (c.w <= 0 || c.h <= 0) return false;
  if (!ptInRect(c.x, c.x + c.w, c.y, c.y + c.h, p)) return false;
  const double rx = std::min(c.rx2, c.w / 2), ry = std::min(c.ry2, c.h / 2);
  if (rx <= 0 || ry <= 0) return true; // 直角矩形
  const double qx = std::abs(p.x - (c.x + c.w / 2)) - (c.w / 2 - rx);
  const double qy = std::abs(p.y - (c.y + c.h / 2)) - (c.h / 2 - ry);
  if (qx <= 0 || qy <= 0) return true; // 非角区，矩形内即命中
  const double nx = qx / rx, ny = qy / ry;
  return nx * nx + ny * ny <= 1.0 + kHitEps;
}

} // namespace

bool hitAny(const Frame& frame, const Vec2& ptInScene, IMeasure* measure) {
  // 菜单矩形优先（menu 层注入）：命中任一即收
  for (const Rect& r : frame.extraRects)
    if (ptInRect(r.l, r.r, r.t, r.b, ptInScene)) return true;

  for (const ShapeCmd& c : frame.cmds) {
    switch (c.kind) {
      case ShapeCmd::Kind::Ellipse:   if (ptInEllipse(c, ptInScene)) return true; break;
      case ShapeCmd::Kind::QuadPath:  if (ptInQuadBBox(c, ptInScene)) return true; break;
      case ShapeCmd::Kind::RoundRect: if (ptInRoundRect(c, ptInScene)) return true; break;
      case ShapeCmd::Kind::Text:      if (measure && ptInTextBox(c, ptInScene, *measure)) return true; break;
      case ShapeCmd::Kind::Line:
        // Line 不判定：仅 dizzy 眼 X（3px，位于眼白椭圆内）与舌杆（6px，尖端圆头椭圆已
        // 覆盖 tip）——细杆紧邻已判定形状，独立命中价值趋零，点中概率可忽略。
        break;
    }
  }
  return false;
}

} // namespace pet

// ── 原 menu_model.cpp ──
// menu_model.cpp — 右键菜单纯逻辑实现。
// 逐行对照 pet.html：L103-130（结构/文案）、L1309-1456（hideMenus/checkMenuDismiss/
// screenRectInWindow/menuRoom/placeMenu/showMainMenu/layoutSubMenu/sizeRange）、L58-96（CSS）。
// 注释行号 = pet.html 行号。坐标域见 menu_model.h 头注。

#include <cstdio>
#include <cstring>

namespace pet {
namespace {

inline double clampd(double v, double lo, double hi) { return v < lo ? lo : (v > hi ? hi : v); }
inline bool ptIn(const Rect& r, const Vec2& p) {
  return p.x >= r.l && p.x <= r.r && p.y >= r.t && p.y <= r.b;
}

// 主菜单（L103-107 逐字：互动 ▸ / sep / 关闭桌面宠物）。act 为保留 id
//（基准中两项分别是 miInter hover listener 与 miClose listener，无 data-act）
const MenuEntry kMainEntries[] = {
    {MenuEntryKind::Item, "互动 ▸", "interact"},
    {MenuEntryKind::Sep},
    {MenuEntryKind::Item, "关闭桌面宠物", "close"},
};
constexpr int kMainN = 3;

// 互动子菜单（滑条行 / sep / 7 动作项 / sep / 溜达开关）
// 设计 §菜单：动作项仅收录本版已实现状态（相对基准 L109-131 保持原相对顺序）；
// 后续版本补 sing/hunt/curious/puff/sneeze 时在此追加（基准 L119-120/L123/L126-127
// 的 喂虫子/唱一首/鼓腮啵~/打喷嚏/好奇凑近你 对应状态未移植，终审 I-2 裁定移除）
const MenuEntry kSubEntries[] = {
    {MenuEntryKind::SizeRow},
    {MenuEntryKind::Sep},
    {MenuEntryKind::Item, "跳一下", "hop"},        // L117
    {MenuEntryKind::Item, "呱一声！", "croak"},    // L118
    {MenuEntryKind::Item, "打哈欠", "yawn"},       // L121
    {MenuEntryKind::Item, "左顾右盼", "look"},     // L122
    {MenuEntryKind::Item, "吐舌头", "blep"},       // L124
    {MenuEntryKind::Item, "吹泡泡", "blow"},       // L125
    {MenuEntryKind::Item, "睡觉", "sleep"},        // L128
    {MenuEntryKind::Sep},
    {MenuEntryKind::Item, "溜达：开", "wander"},   // L130（文案随勾选态，subEntry 动态返回）
};
constexpr int kSubN = 11;

// 条目总高（含 margin；CSS 盒模型，逐字 menu_css 常量）
double entryH(const MenuEntry& e) {
  if (e.kind == MenuEntryKind::Sep)
    return menu_css::kSepH + menu_css::kSepMarginV * 2;
  if (e.kind == MenuEntryKind::SizeRow)
    return menu_css::kItemMarginV * 2 + menu_css::kSizePadT + menu_css::kThumbD +
           menu_css::kSizePadB;  // 内容高取拇指 14（flex 行内最高确定项）
  return menu_css::kItemMarginV * 2 + menu_css::kItemPadTB * 2 + menu_css::kLineH;
}

// sizePct 文本（L1436 sizePct.textContent = v + "%"；sizeRange step=1 → 整数）
int pctInt(double pct) { return int(pct + 0.5); }

} // namespace

MenuModel::MenuModel(IMeasure* measure) : m_(measure) {}

double MenuModel::textW(const char* s, double fontPx) const {
  return m_ ? m_->measureText(s, fontPx) : 0.0;
}

// ── 几何重建：主/子菜单 w/h（CSS 盒模型：内容 + padding + border，min-width 兜底）───
void MenuModel::rebuildGeom() {
  char pctBuf[16];
  std::snprintf(pctBuf, sizeof pctBuf, "%d%%", pctInt(pct_));
  const double pctW = std::max(textW(pctBuf, menu_css::kPctFont), menu_css::kPctMinW);

  // 主菜单：最宽 .mi 的 margin-box 决定内容宽
  double w = 0;
  for (int i = 0; i < kMainN; ++i) {
    const MenuEntry& e = kMainEntries[i];
    if (e.kind != MenuEntryKind::Item) continue;
    w = std::max(w, menu_css::kItemMarginH * 2 + menu_css::kItemPadL + menu_css::kItemPadR +
                        textW(e.label, menu_css::kFontPx));
  }
  // content-box 口径（基准无 box-sizing）：min-width 只约束内容宽，padding(8)+border(4) 叠加在外
  // → min-width 生效时 offsetWidth = 150+12 = 162（与 .gmenu 实测一致）
  mainW_ = std::max(menu_css::kMenuMinW, w) + menu_css::kMenuPadH * 2 + menu_css::kBorder * 2;
  mainH_ = menu_css::kBorder * 2 + menu_css::kMenuPadV * 2;
  for (int i = 0; i < kMainN; ++i) mainH_ += entryH(kMainEntries[i]);

  // 子菜单：滑条行（L86-96 sizerow：padL8 + 🐆11px + gap + 轨道120 + gap + 🐆🐸🐸14px + gap
  // + pct12px + padR10）与动作项取最宽
  double sw = menu_css::kItemMarginH * 2 + menu_css::kSizePadL +
              textW("\xF0\x9F\x90\xB8", menu_css::kLabFont) + menu_css::kSizeGap + menu_css::kTrackW +
              menu_css::kSizeGap + textW("\xF0\x9F\x90\xB8\xF0\x9F\x90\xB8\xF0\x9F\x90\xB8", menu_css::kLabBigFont) +
              menu_css::kSizeGap + pctW + menu_css::kSizePadR;
  for (int i = 0; i < kSubN; ++i) {
    const MenuEntry& e = kSubEntries[i];
    if (e.kind != MenuEntryKind::Item) continue;
    sw = std::max(sw, menu_css::kItemMarginH * 2 + menu_css::kItemPadL + menu_css::kItemPadR +
                          textW(e.label, menu_css::kFontPx));
  }
  subW_ = std::max(menu_css::kMenuMinW, sw) + menu_css::kMenuPadH * 2 + menu_css::kBorder * 2;  // content-box 同上
  subH_ = menu_css::kBorder * 2 + menu_css::kMenuPadV * 2;
  for (int i = 0; i < kSubN; ++i) subH_ += entryH(kSubEntries[i]);
}

// ── 开合 ───

// placeMenu（L1357-1371）+ showMainMenu（L1372-1375）：窗口域点击点 clamp 到
// 「归属屏 ∩ 窗口」双约束（menuRoom L1357-1366：4px 边距 + max(minL,…) 兜底）
void MenuModel::layout(const Vec2& clickPt, const Rect& home, const Rect& win) {
  home_ = home;
  win_ = win;
  rebuildGeom();
  const Rect sr = screenRectInWin();  // L1341-1352：home 屏 − 窗口位置
  const double minL = std::max(4.0, sr.l + 4.0);
  const double minT = std::max(4.0, sr.t + 4.0);
  const double maxL = std::max(minL, std::min(kWinMaxW - mainW_ - 4.0, sr.r - mainW_ - 4.0));
  const double maxT = std::max(minT, std::min(kWinMaxH - mainH_ - 4.0, sr.b - mainH_ - 4.0));
  main_.l = clampd(clickPt.x - win.l, minL, maxL);
  main_.t = clampd(clickPt.y - win.t, minT, maxT);
  main_.r = main_.l + mainW_;
  main_.b = main_.t + mainH_;
  open_ = true;
  subOpen_ = false;       // placeMenu L1371：menuInter.style.display = "none"
  sub_ = {};
  away_ = 0;
}

bool MenuModel::isOpen() const { return open_; }        // menuWinOpen → TickInput.menuOpen
bool MenuModel::isSubOpen() const { return subOpen_; }  // menuInter 显示中

// hideMenus（L1314-1320）：全收 + menuAwayTicks = 0
void MenuModel::hide() {
  open_ = false;
  subOpen_ = false;
  sub_ = {};
  away_ = 0;
}

// miInter mouseenter（L1377-1381）：展开子菜单并 layoutSubMenu(r.top)
void MenuModel::openSub() {
  if (!open_) return;
  subOpen_ = true;
  layoutSub(main_.t);
}

// layoutSubMenu（L1392-1413）逐字：默认展开在主菜单右侧（left = r - 2）、与主菜单顶部对齐；
// 右侧空间不足且左侧更宽 → 翻到左侧（left = m.left - subW + 2）；下方空间不足 → 整体上移贴
// maxT（菜单高最多到「屏幕底 / 窗口底」中更靠上的那个）；内容超高 → maxHeight 滚动。
void MenuModel::layoutSub(double top) {
  const Rect sr = screenRectInWin();
  const double need = subH_;  // scrollHeight + 14 = border-box 高（L1395 自身 padding + border）
  const double maxT = std::max(8.0, std::min(kWinMaxH - 8.0, sr.b - 8.0));
  const double realH = std::min(need, std::max(120.0, maxT - 8.0));
  const double rightRoom = sr.r - 4.0 - (main_.r - 2.0);
  const double leftRoom = (main_.l - 2.0) - (sr.l + 4.0);
  double left = main_.r - 2.0;
  if (rightRoom < subW_ && leftRoom > rightRoom) left = main_.l - subW_ + 2.0;
  const double minL = std::max(4.0, sr.l + 4.0);
  const double maxL = std::max(minL, std::min(kWinMaxW - subW_ - 4.0, sr.r - subW_ - 4.0));
  sub_.l = clampd(left, minL, maxL);
  sub_.t = clampd(top, 8.0, std::max(8.0, maxT - realH));
  sub_.r = sub_.l + subW_;
  sub_.b = sub_.t + realH;
  subMaxH_ = std::max(120.0, realH - 14.0);  // L1411-1412 maxHeight（内容超高时滚动）
}

// ── 离开收起（checkMenuDismiss L1325-1331 逐字）───
void MenuModel::tick(bool cursorInMenu) {
  if (!open_) { away_ = 0; return; }        // L1326
  if (cursorInMenu) { away_ = 0; return; }  // L1330 回入清零
  if (++away_ >= kMenuAwayTicks) { away_ = 0; hide(); }  // L1331：30 帧 ≈ 1.2s
}

// ── 命中：子菜单展开且 pt 在子菜单内 → 子菜单条目优先；否则主菜单；否则 None ───
MenuHitResult MenuModel::hit(const Vec2& pt) const {
  MenuHitResult r;
  if (subOpen_ && ptIn(sub_, pt)) {
    for (int i = 0; i < kSubN; ++i) {
      const Rect e = subEntryRect(i);
      if (pt.y < e.t || pt.y > e.b) continue;
      const MenuEntry& en = kSubEntries[i];
      if (en.kind == MenuEntryKind::Item) {
        r.kind = MenuHitResult::Kind::Act;
        r.act = en.act;  // data-act 逐字，app 层直传 runAction（L1447-1455）
      } else if (en.kind == MenuEntryKind::SizeRow) {
        r.kind = MenuHitResult::Kind::SizeRow;
      }
      return r;
    }
    return r;
  }
  if (open_ && ptIn(main_, pt)) {
    for (int i = 0; i < kMainN; ++i) {
      const Rect e = mainEntryRect(i);
      if (pt.y < e.t || pt.y > e.b) continue;
      const MenuEntry& en = kMainEntries[i];
      if (en.kind == MenuEntryKind::Item)
        r.kind = std::strcmp(en.act, "interact") == 0 ? MenuHitResult::Kind::Interact
                                                      : MenuHitResult::Kind::Close;
      return r;
    }
  }
  return r;
}

// ── 滑条映射（sizeRange L1434-1439；简报口径：轨道端点线性，clamp [50,200]）───
double MenuModel::sliderPct(double trackX) const {
  const Rect tr = trackRect();
  return clampd(50.0 + (trackX - tr.l) / (tr.r - tr.l) * 150.0, 50.0, 200.0);
}
double MenuModel::sliderX(double pct) const {
  const Rect tr = trackRect();
  return (clampd(pct, 50.0, 200.0) - 50.0) / 150.0 * (tr.r - tr.l);  // 相对轨道起点的偏移（调用方 + tr.l 得绝对坐标）
}
double MenuModel::sliderPct() const { return pct_; }
void MenuModel::setSliderPct(double p) {
  pct_ = clampd(p, 50.0, 200.0);  // applyScale L1425：K = clamp(k, 0.5, 2.0) 的滑条侧等价
  rebuildGeom();
}

// ── 配置对接 ───
void MenuModel::setFromConfig(const PetConfig& c) {
  pct_ = clampd(c.scale * 100.0, 50.0, 200.0);
  setWander(c.wander);
  rebuildGeom();
}
void MenuModel::setToConfig(PetConfig& c) const { c.scale = pct_ / 100.0; }
void MenuModel::setWander(bool on) { wander_ = on; }
const char* MenuModel::wanderLabel() const { return wander_ ? "溜达：开" : "溜达：关"; }  // L539

// ── 几何 ───
Rect MenuModel::mainRect() const { return main_; }
Rect MenuModel::subRect() const { return sub_; }
double MenuModel::subMaxHeight() const { return subMaxH_; }
int MenuModel::mainCount() const { return kMainN; }
int MenuModel::subCount() const { return kSubN; }
MenuEntry MenuModel::mainEntry(int i) const { return kMainEntries[i]; }
MenuEntry MenuModel::subEntry(int i) const {
  MenuEntry e = kSubEntries[i];
  if (e.kind == MenuEntryKind::Item && std::strcmp(e.act, "wander") == 0)
    e.label = wanderLabel();  // L539：「溜达：」+ 开/关
  return e;
}

// 条目含 margin 的命中/绘制区（x 取内容区全宽；y 逐条累加）
Rect MenuModel::mainEntryRect(int i) const {
  double y = main_.t + menu_css::kBorder + menu_css::kMenuPadV;
  for (int k = 0; k < i; ++k) y += entryH(kMainEntries[k]);
  return {main_.l + menu_css::kBorder + menu_css::kMenuPadH,
          main_.r - menu_css::kBorder - menu_css::kMenuPadH, y, y + entryH(kMainEntries[i])};
}
Rect MenuModel::subEntryRect(int i) const {
  double y = sub_.t + menu_css::kBorder + menu_css::kMenuPadV;
  for (int k = 0; k < i; ++k) y += entryH(kSubEntries[k]);
  return {sub_.l + menu_css::kBorder + menu_css::kMenuPadH,
          sub_.r - menu_css::kBorder - menu_css::kMenuPadH, y, y + entryH(kSubEntries[i])};
}

// 滑条轨道（sizerow L87-96：padL8 + 🐆 + gap 后是 120px 轨道；垂直在行内居中）
Rect MenuModel::trackRect() const {
  const Rect row = subEntryRect(0);  // margin box
  const double x0 = row.l + menu_css::kItemMarginH + menu_css::kSizePadL +
                   textW("\xF0\x9F\x90\xB8", menu_css::kLabFont) + menu_css::kSizeGap;
  const double cy = (row.t + row.b) / 2;
  return {x0, x0 + menu_css::kTrackW, cy - menu_css::kTrackH / 2, cy + menu_css::kTrackH / 2};
}

} // namespace pet
