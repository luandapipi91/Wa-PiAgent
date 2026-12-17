// 迷你断言宏（供后续测试文件复用）：CHECK 精确断言，ACHECK 浮点近似断言
#pragma once
#include <cstdio>
#include <cstdlib>

// inline 变量：全程序唯一实例，多 TU 失败计数正确累计，退出码才能反映跨文件失败
inline int g_fail = 0;

// 汇总报告：返回退出码（0 = 全部通过）
inline int report() { std::printf(g_fail ? "TESTS FAILED\n" : "ALL PASS\n"); return g_fail ? 1 : 0; }
#define CHECK(cond) do { if (!(cond)) { ++g_fail; std::printf("FAIL %s:%d %s\n", __FILE__, __LINE__, #cond); } } while (0)
#define ACHECK(a, b) do { if (std::abs((a) - (b)) > 1e-9) { ++g_fail; std::printf("FAIL %s:%d %s != %s\n", __FILE__, __LINE__, #a, #b); } } while (0)
