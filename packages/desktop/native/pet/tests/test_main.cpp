// pet_types 常量层测试（数值逐字来自 pet.html）+ 各测试文件注册调用
#include "test_macros.h"
#include "src/pet_types.h"

bool test_json_and_config(); // tests/test_util.cpp（任务 2）
bool test_state();           // tests/test_state.cpp（任务 3）
bool test_model();           // tests/test_model.cpp（任务 6）
bool test_hit_geometry();    // tests/test_util.cpp（任务 7）
bool test_menu_model();      // tests/test_util.cpp（任务 8）
bool test_pipe();            // tests/test_pipe.cpp（任务 9）
bool test_dpi_util();        // tests/test_util_dpi.cpp（任务 10）

int main() {
  using namespace pet;
  CHECK(kTickMs == 40); CHECK(kBaseW == 260); ACHECK(kBaseAx, 130);
  CHECK(kWinMaxW == 560 && kWinMaxH == 660); ACHECK(kPetEdgeMargin, 12);
  CHECK(kSleepAfterMin == 1750 && kSleepAfterMax == 2750);
  CHECK(kGazeIdleTicks == 100); CHECK(kMenuAwayTicks == 30);
  CHECK(kBaseH == 258); ACHECK(kBaseS, 0.9);
  CHECK(kSleepDurMin == 375 && kSleepDurMax == 750);
  CHECK(kHopEveryMin == 300 && kHopEveryMax == 1000);
  CHECK(kSpecialEveryMin == 1000 && kSpecialEveryMax == 2250);
  // DIP 域锚点公式：AY = WIN_H/2 + 54K = 183K
  ACHECK(258.0 / 2 + pet::kFrogCenterDy, 183.0);
  // 注册表：各测试文件入口（CHECK 内部直接累计 g_fail，report() 汇总）
  test_json_and_config();
  test_state();
  test_model();
  test_hit_geometry();
  test_menu_model();
  test_pipe();
  test_dpi_util();
  return report();
}
