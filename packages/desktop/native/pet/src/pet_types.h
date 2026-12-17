// pet_types.h — 常量层，数值逐字来自 pet.html，不得四舍五入或改写
#pragma once

#include <array>
#include <cstdint>
#include <string>
#include <vector>

namespace pet {

// 公共几何/配置类型（计划文档“公共类型一次性定死”，任务 2 起 config/json 消费）
struct Vec2 { double x = 0, y = 0; };
struct Rect { double l = 0, r = 0, t = 0, b = 0; };  // 屏幕矩形（pet.html screenAt 返回 {l,r,t,b}，溜达任务消费）
struct PetConfig { double scale = 1.0; bool wander = true; Vec2 pos{}; };

// 帧率与基础窗口
constexpr int kTickMs = 40;          // 主循环 tick 间隔
constexpr double kBaseW = 260.0;     // 基础宽度
constexpr double kBaseAx = 130.0;    // 基础锚点 X（BASE_W/2）
constexpr double kBaseH = 258.0;     // 基础高度
constexpr double kBaseS = 0.9;       // 基础缩放
constexpr int kWinMaxW = 560;        // 窗口最大宽
constexpr int kWinMaxH = 660;        // 窗口最大高
constexpr double kPetEdgeMargin = 12.0; // 宠物贴边留白

// 睡眠触发阈值（tick 数区间）
constexpr int kSleepAfterMin = 1750; // 约 70s @40ms
constexpr int kSleepAfterMax = 2750; // 约 110s @40ms

// 睡眠时长（秒区间）
constexpr int kSleepDurMin = 375;
constexpr int kSleepDurMax = 750;

// 跳跃触发间隔（tick 区间）
constexpr int kHopEveryMin = 300;
constexpr int kHopEveryMax = 1000;

// 特殊动作触发间隔（tick 区间）
constexpr int kSpecialEveryMin = 1000;
constexpr int kSpecialEveryMax = 2250;

// 行为状态 tick 阈值
constexpr int kGazeIdleTicks = 100;  // 发呆/注视切换
constexpr int kMenuAwayTicks = 30;   // 菜单离开判定

// DIP 域锚点：AY = WIN_H/2 + 54K = 183K
constexpr double kFrogCenterDy = 54.0;

// 渲染指令（任务 1 公共类型块：frog_model 输出、gfx_d2d 消费）。
// 坐标均为场景域（窗口内 DIP）；命令由 frog_model 在生成时做完变换，渲染器不再变换。
struct ShapeCmd {
  enum class Kind { Ellipse, QuadPath, Line, RoundRect, Text } kind;
  double cx=0, cy=0, rx=0, ry=0, rotateDeg=0;        // Ellipse（rotate 用于腿脚）
  std::vector<std::array<double,4>> quads;           // QuadPath: 逐段 {cpx,cpy,x,y}；quads[0]={起点×4}零长段（隐式 moveTo 目标），
                                                     //   后续每段起点=前段终点；直线段控制点=段起点；Z 闭合=末段直线回起点
  double x1=0,y1=0,x2=0,y2=0;                        // Line
  double x=0,y=0,w=0,h=0,rx2=0,ry2=0;                // RoundRect
  std::string text; double fontSize=0;               // Text（DWrite 绘制；y=SVG 基线，逐字坐标）
  bool boldText = true;                              // 字重：基准 SVG text 全 bold（默认）；
                                                     //   菜单条目文字（.mi 无 font-weight）置 false
  float strokeW=0, opacity=1; bool fill=false, stroke=false;
  uint32_t fillArgb=0, strokeArgb=0;                 // 0xAARRGGBB
};

} // namespace pet
