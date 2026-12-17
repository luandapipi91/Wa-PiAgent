// infra.h — 合并重构产物（纯机械合并）：原 json.h + config.h + pipe_client.h 原样保序拼接，
// 仅去重 include、guard 改名 INFRA_H；代码与注释逻辑零改动。
#ifndef INFRA_H
#define INFRA_H

// ── 原 json.h ──
// json.h — 极简 JSON writer/parser：只覆盖自家 6 条协议消息与 guagua_config.json
// 不做数组/多级嵌套/unicode 转义（YAGNI）；转义支持 \" \\ \n
#include <map>
#include <optional>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace pet {

struct JsonVal {
  enum class Kind { Str, Num, Bool, Map };
  Kind kind = Kind::Str;
  std::string s;                       // Kind::Str
  double d = 0;                        // Kind::Num
  bool b = false;                      // Kind::Bool
  std::map<std::string, JsonVal> m;    // Kind::Map（自家数据最多嵌套一层）

  JsonVal() = default;
  JsonVal(const char* v) : s(v) {}
  JsonVal(std::string v) : s(std::move(v)) {}
  JsonVal(double v) : kind(Kind::Num), d(v) {}
  JsonVal(bool v) : kind(Kind::Bool), b(v) {}
  JsonVal(std::map<std::string, JsonVal> v) : kind(Kind::Map), m(std::move(v)) {}
};

using KV = std::pair<std::string, JsonVal>;

// 紧凑序列化：{"k":v,...}；数字 %.17g 保证 double 无损往返
std::string jsonWrite(const std::vector<KV>& kvs);

// 解析失败（空串/半截/未识别转义/尾部垃圾/顶层非对象）→ nullopt，不抛异常
std::optional<std::map<std::string, JsonVal>> jsonParse(std::string_view sv);

} // namespace pet

// ── 原 config.h ──
// config.h — guagua_config.json 读写
// 容错（审查重点3）：文件不存在/解析失败/字段类型错 → 静默回默认 PetConfig{}；scale 读入后 clamp [0.5,2.0]
// saveConfig 写临时文件后原子 rename，防半截文件
#include <cstdio>
#include <string>

#include "src/pet_types.h"

namespace pet {

PetConfig loadConfig(const std::wstring& path);
void saveConfig(const std::wstring& path, const PetConfig& cfg);

// 写入核心（可测失败注入点）：全部写入且关闭成功才返回 true；
// saveConfig 在 false 时删除临时文件且不 rename，保留旧好配置
bool writeAll(FILE* f, const std::string& data);

using WriteFn = bool (*)(FILE*, const std::string&);

// saveConfig 的可注入形态（测试用）：writeFn 返回 false → 删 tmp 不 rename，旧配置保留
void saveConfigWith(const std::wstring& path, const PetConfig& cfg, WriteFn writeFn);

} // namespace pet

// ── 原 pipe_client.h ──
// pipe_client.h — 命名管道客户端 + 6 消息行协议（\n 分帧）
// 设计 §5：host→pet hello/celebrate/shutdown；pet→host ready/show-main/closed
// 编解码层（消息↔行）为纯函数，测试不碰 Win32；PipeClient 实现在 pipe_client.cpp（可 include windows.h）
#include <deque>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace pet {

// 协议消息；None = 未知 cmd/evt / 非法 JSON（向前兼容，消费方 switch 落 default 忽略）
struct ProtoMsg {
  enum class Kind { None, Hello, Celebrate, Shutdown, Ready, ShowMain, Closed };
  Kind kind = Kind::None;
  std::string config;  // 仅 Hello 携带（配置文件路径，JSON 文本里反斜杠转义）
};

// —— 编解码纯函数（行内 JSON，不含 \n；\n 由 sendLine/LineBuffer 负责补/拆）——
// host→pet
std::string encodeHello(const std::string& configPath);  // {"cmd":"hello","config":"…"}
std::string encodeCelebrate();                           // {"cmd":"celebrate"}
std::string encodeShutdown();                            // {"cmd":"shutdown"}
// pet→host
std::string encodeReady();                               // {"evt":"ready"}
std::string encodeShowMain();                            // {"evt":"show-main"}
std::string encodeClosed();                              // {"evt":"closed"}

// 行 → 消息：未知 cmd/evt、非法 JSON、无 cmd/evt、空行 → None（绝不抛/崩）
ProtoMsg decodeLine(std::string_view line);

// \n 分帧行缓冲：喂原始字节，吐凑齐的完整行（不含 \n）；半截行留待下次 feed（粘包/分帧统一处理）
class LineBuffer {
public:
  std::vector<std::string> feed(std::string_view data);
private:
  std::string tail_;  // 最后一个 \n 之后的残留
};

// 命名管道客户端（Win32）。poll 非阻塞：PeekNamedPipe 探量，无数据直接返回。
class PipeClient {
public:
  bool disconnected = false;  // 对端断开（ReadFile/PeekNamedPipe ERROR_BROKEN_PIPE 置位）；app 层据此自杀退出

  ~PipeClient();
  bool connect(const char* pipeName);      // CreateFile 打开宿主管道；失败 false
  bool sendLine(const std::string& line);  // 写一行（自动补 \n）；失败置 disconnected 并返回 false
  std::optional<ProtoMsg> poll();          // 非阻塞取一条消息；暂无完整消息 → nullopt

private:
  void* handle_ = nullptr;        // HANDLE（void* 避免 json/Win32 头进本头文件）
  LineBuffer lines_;
  std::deque<ProtoMsg> pending_;  // 一次 ReadFile 常读到多行，排队后 poll 逐条吐
};

} // namespace pet

#endif // INFRA_H
