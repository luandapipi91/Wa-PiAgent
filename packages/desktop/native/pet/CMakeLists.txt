cmake_minimum_required(VERSION 3.20)
project(guagua_pet CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

# Win10 API 版本 gate（WS_EX_NOREDIRECTIONBITMAP / D2D1_1 / GetDpiForWindow 等）+ UNICODE 语义
add_compile_definitions(WINVER=0x0A00 _WIN32_WINNT=0x0A00 NTDDI_VERSION=0x0A000000 UNICODE _UNICODE)

# 合并重构后源清单（src 8 文件 / tests 3 文件；旧 27 文件已删，映射见合并报告）
add_executable(pet_tests
  tests/test_main.cpp
  tests/test_all.cpp
  src/pet_core.cpp
  src/frog_render.cpp
  src/infra.cpp
)
target_include_directories(pet_tests PRIVATE ${CMAKE_CURRENT_SOURCE_DIR})

add_executable(guagua
  src/pet_core.cpp
  src/frog_render.cpp
  src/infra.cpp
  src/app_platform.cpp
)
set_target_properties(guagua PROPERTIES CXX_STANDARD 20)
target_include_directories(guagua PRIVATE ${CMAKE_CURRENT_SOURCE_DIR})
target_link_libraries(guagua PRIVATE d2d1 dwrite dcomp d3d11 dxgi ole32 uuid user32 gdi32 shell32 shcore)
target_link_options(guagua PRIVATE -mwindows -static -static-libgcc -static-libstdc++)
