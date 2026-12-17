// infra.cpp — 合并重构产物（纯机械合并）：原 json.cpp + config.cpp + pipe_client.cpp 原样保序拼接，
// 仅平台头 windows.h 统一顶部；代码与注释逻辑零改动。
#include "src/infra.h"

#include <windows.h>  // 原 config.cpp / pipe_client.cpp 各自的平台头，合并后统一顶部

// ── 原 json.cpp ──

#include <cstdio>
#include <cstdlib>

namespace pet {
namespace {

void writeStr(std::string& out, std::string_view v) {
  out += '"';
  for (char c : v) {
    switch (c) {
      case '"':  out += "\\\""; break;
      case '\\': out += "\\\\"; break;
      case '\n': out += "\\n";  break;
      default:   out += c;
    }
  }
  out += '"';
}

void writeVal(std::string& out, const JsonVal& v) {
  switch (v.kind) {
    case JsonVal::Kind::Str: writeStr(out, v.s); break;
    case JsonVal::Kind::Num: {
      char buf[32];
      std::snprintf(buf, sizeof buf, "%.17g", v.d);
      out += buf;
      break;
    }
    case JsonVal::Kind::Bool: out += v.b ? "true" : "false"; break;
    case JsonVal::Kind::Map: {
      out += '{';
      bool first = true;
      for (const auto& [k, val] : v.m) {
        if (!first) out += ',';
        first = false;
        writeStr(out, k);
        out += ':';
        writeVal(out, val);
      }
      out += '}';
      break;
    }
  }
}

// 手写解析器：跳空白 → 字符串/数字/bool/对象，失败一律 return false
struct Parser {
  std::string_view s;
  size_t i = 0;

  void ws() {
    while (i < s.size() && (s[i] == ' ' || s[i] == '\t' || s[i] == '\r' || s[i] == '\n')) ++i;
  }
  bool eat(char c) {
    ws();
    if (i < s.size() && s[i] == c) { ++i; return true; }
    return false;
  }
  bool parseStr(std::string& out) {
    if (!eat('"')) return false;
    out.clear();
    while (i < s.size()) {
      char c = s[i++];
      if (c == '"') return true;
      if (c == '\\') {
        if (i >= s.size()) return false;
        switch (s[i++]) {
          case '"':  out += '"';  break;
          case '\\': out += '\\'; break;
          case 'n':  out += '\n'; break;
          default:   return false; // \t \r \b \f \u 等自家协议不产生 → 解析失败
        }
      } else {
        out += c;
      }
    }
    return false; // 引号未闭合
  }
  bool parseVal(JsonVal& v) {
    ws();
    if (i >= s.size()) return false;
    char c = s[i];
    if (c == '"') { v.kind = JsonVal::Kind::Str; return parseStr(v.s); }
    if (c == 't' && s.compare(i, 4, "true") == 0) {
      i += 4; v.kind = JsonVal::Kind::Bool; v.b = true; return true;
    }
    if (c == 'f' && s.compare(i, 5, "false") == 0) {
      i += 5; v.kind = JsonVal::Kind::Bool; v.b = false; return true;
    }
    if (c == '{') return parseMap(v);
    if (c == '-' || (c >= '0' && c <= '9')) {
      std::string tmp(s.substr(i));
      char* end = nullptr;
      double d = std::strtod(tmp.c_str(), &end);
      if (end == tmp.c_str()) return false;
      i += static_cast<size_t>(end - tmp.c_str());
      v.kind = JsonVal::Kind::Num; v.d = d;
      return true;
    }
    return false;
  }
  bool parseMap(JsonVal& v) {
    if (!eat('{')) return false;
    v.kind = JsonVal::Kind::Map;
    if (eat('}')) return true;
    while (true) {
      std::string key;
      if (!parseStr(key)) return false;
      if (!eat(':')) return false;
      JsonVal val;
      if (!parseVal(val)) return false;
      v.m[std::move(key)] = std::move(val);
      if (eat(',')) continue;
      return eat('}');
    }
  }
};

} // namespace

std::string jsonWrite(const std::vector<KV>& kvs) {
  std::string out = "{";
  bool first = true;
  for (const auto& [k, v] : kvs) {
    if (!first) out += ',';
    first = false;
    writeStr(out, k);
    out += ':';
    writeVal(out, v);
  }
  return out + "}";
}

std::optional<std::map<std::string, JsonVal>> jsonParse(std::string_view sv) {
  Parser p{sv};
  JsonVal v;
  if (!p.parseMap(v)) return std::nullopt; // 顶层必须为对象（含空串/半截）
  p.ws();
  if (p.i != sv.size()) return std::nullopt; // 尾部垃圾
  return std::move(v.m);
}

} // namespace pet

// ── 原 config.cpp ──
//（原 #include <windows.h> 注释：MoveFileExW —— CRT rename 在目标已存在时失败
//（无 POSIX 替换语义，冒烟实证）；合并后平台头统一顶部）

#include <cstdio>
#include <map>


namespace pet {
namespace {

double clampScale(double v) {
  if (v < 0.5) return 0.5;
  if (v > 2.0) return 2.0;
  return v;
}

const JsonVal* find(const std::map<std::string, JsonVal>& m, const char* key) {
  auto it = m.find(key);
  return it == m.end() ? nullptr : &it->second;
}

// 读整个文件；打不开返回空串（上游按解析失败回默认）
std::string readFile(const std::wstring& path) {
  FILE* f = _wfopen(path.c_str(), L"rb");
  if (!f) return {};
  std::string out;
  char buf[4096];
  size_t n;
  while ((n = std::fread(buf, 1, sizeof buf, f)) > 0) out.append(buf, n);
  std::fclose(f);
  return out;
}

} // namespace

bool writeAll(FILE* f, const std::string& data) {
  if (!f) return false;
  bool ok = std::fwrite(data.data(), 1, data.size(), f) == data.size();
  return (std::fclose(f) == 0) && ok; // 短写也必须关句柄，结果取与
}

PetConfig loadConfig(const std::wstring& path) {
  auto m = jsonParse(readFile(path));
  if (!m) return PetConfig{}; // 文件不存在/空/半截/尾垃圾 → 默认

  PetConfig c{};
  if (const JsonVal* v = find(*m, "scale")) {
    if (v->kind != JsonVal::Kind::Num) return PetConfig{}; // 类型错 → 整体回默认
    c.scale = clampScale(v->d);
  }
  if (const JsonVal* v = find(*m, "wander")) {
    if (v->kind != JsonVal::Kind::Bool) return PetConfig{};
    c.wander = v->b;
  }
  if (const JsonVal* v = find(*m, "pos")) {
    if (v->kind != JsonVal::Kind::Map) return PetConfig{};
    const JsonVal* x = find(v->m, "x");
    const JsonVal* y = find(v->m, "y");
    if (!x || !y || x->kind != JsonVal::Kind::Num || y->kind != JsonVal::Kind::Num) return PetConfig{};
    c.pos = {x->d, y->d};
  }
  return c;
}

void saveConfigWith(const std::wstring& path, const PetConfig& cfg, WriteFn writeFn) {
  std::string j = jsonWrite({
      {"scale", JsonVal(cfg.scale)},
      {"wander", JsonVal(cfg.wander)},
      {"pos", JsonVal(std::map<std::string, JsonVal>{
                  {"x", JsonVal(cfg.pos.x)}, {"y", JsonVal(cfg.pos.y)}})},
  });
  std::wstring tmp = path + L".tmp";
  FILE* f = _wfopen(tmp.c_str(), L"wb");
  if (!f) return; // 打不开：静默放弃（下次启动回默认，不崩溃）
  if (!writeFn(f, j)) {
    _wremove(tmp.c_str()); // 写失败（磁盘满等）：删临时文件不 rename，保留旧好配置
    return;
  }
  // Windows CRT _wrename 不覆盖已存在目标（任务10 冒烟回归：首次写入成功、之后静默不落盘），
  // 用 MoveFileExW+REPLACE 显式替换（同盘 NTFS 元数据操作，保持原子提交语义）；
  // 失败清理临时文件，保留旧好配置
  if (!MoveFileExW(tmp.c_str(), path.c_str(), MOVEFILE_REPLACE_EXISTING))
    _wremove(tmp.c_str());
}

void saveConfig(const std::wstring& path, const PetConfig& cfg) {
  saveConfigWith(path, cfg, &writeAll); // 生产路径接入写失败检查
}

} // namespace pet

// ── 原 pipe_client.cpp ──
// pipe_client.cpp — 命名管道客户端实现（Win32）+ 6 消息行编解码
// 唯一 include windows.h 的纯逻辑模块之一；编解码函数保持无 Win32 依赖供 test_pipe.cpp 测试



namespace pet {
namespace {

// 消息行查表：方向由键名区分（cmd=host→pet，evt=pet→host）；查不到落 None
const char* const kCmds[] = {"hello", "celebrate", "shutdown"};
const ProtoMsg::Kind kCmdKinds[] = {ProtoMsg::Kind::Hello, ProtoMsg::Kind::Celebrate, ProtoMsg::Kind::Shutdown};
const char* const kEvts[] = {"ready", "show-main", "closed"};
const ProtoMsg::Kind kEvtKinds[] = {ProtoMsg::Kind::Ready, ProtoMsg::Kind::ShowMain, ProtoMsg::Kind::Closed};

template <size_t N>
ProtoMsg::Kind match(const char* const (&names)[N], const ProtoMsg::Kind (&kinds)[N], const std::string& v) {
  for (size_t i = 0; i < N; ++i)
    if (v == names[i]) return kinds[i];
  return ProtoMsg::Kind::None;
}

} // namespace

std::string encodeHello(const std::string& configPath) {
  return jsonWrite({{"cmd", JsonVal("hello")}, {"config", JsonVal(configPath)}});
}
std::string encodeCelebrate() { return jsonWrite({{"cmd", JsonVal("celebrate")}}); }
std::string encodeShutdown() { return jsonWrite({{"cmd", JsonVal("shutdown")}}); }
std::string encodeReady() { return jsonWrite({{"evt", JsonVal("ready")}}); }
std::string encodeShowMain() { return jsonWrite({{"evt", JsonVal("show-main")}}); }
std::string encodeClosed() { return jsonWrite({{"evt", JsonVal("closed")}}); }

ProtoMsg decodeLine(std::string_view line) {
  ProtoMsg out;
  auto j = jsonParse(line);
  if (!j) return out;  // 非法 JSON / 空行 → None
  if (auto cmd = j->find("cmd"); cmd != j->end()) {
    out.kind = match(kCmds, kCmdKinds, cmd->second.s);
    if (out.kind == ProtoMsg::Kind::Hello)
      if (auto cfg = j->find("config"); cfg != j->end()) out.config = cfg->second.s;
    return out;
  }
  if (auto evt = j->find("evt"); evt != j->end()) out.kind = match(kEvts, kEvtKinds, evt->second.s);
  return out;
}

std::vector<std::string> LineBuffer::feed(std::string_view data) {
  std::vector<std::string> out;
  size_t start = 0;
  while (true) {
    size_t nl = data.find('\n', start);
    if (nl == std::string_view::npos) break;
    std::string full = std::move(tail_);
    tail_.clear();
    full += data.substr(start, nl - start);
    out.push_back(std::move(full));
    start = nl + 1;
  }
  tail_ += data.substr(start);  // 尾部无 \n：残留到下次
  return out;
}

PipeClient::~PipeClient() {
  if (handle_) CloseHandle(handle_);
}

bool PipeClient::connect(const char* pipeName) {
  if (handle_) return true;
  HANDLE h = CreateFileA(pipeName, GENERIC_READ | GENERIC_WRITE, 0, nullptr, OPEN_EXISTING, 0, nullptr);
  if (h == INVALID_HANDLE_VALUE) return false;
  handle_ = h;
  return true;
}

bool PipeClient::sendLine(const std::string& line) {
  if (disconnected || !handle_) return false;
  std::string out = line;
  out += '\n';
  DWORD wrote = 0;
  if (!WriteFile(handle_, out.data(), static_cast<DWORD>(out.size()), &wrote, nullptr) ||
      wrote != out.size()) {
    disconnected = true;  // 写失败即视为断开（app 层据此走自杀路径）
    return false;
  }
  return true;
}

std::optional<ProtoMsg> PipeClient::poll() {
  if (disconnected) return std::nullopt;
  if (!pending_.empty()) {
    ProtoMsg m = std::move(pending_.front());
    pending_.pop_front();
    return m;
  }
  if (!handle_) return std::nullopt;
  // 非阻塞探量：无数据立即返回，绝不阻塞渲染 tick
  DWORD avail = 0;
  if (!PeekNamedPipe(handle_, nullptr, 0, nullptr, &avail, nullptr)) {
    disconnected = true;  // 宿主关闭句柄/进程退出 → ERROR_BROKEN_PIPE
    return std::nullopt;
  }
  if (avail == 0) return std::nullopt;
  char buf[4096];
  DWORD got = 0;
  if (!ReadFile(handle_, buf, sizeof buf, &got, nullptr)) {
    disconnected = true;  // ReadFile ERROR_BROKEN_PIPE（审查重点 2：app 层据此自杀退出）
    return std::nullopt;
  }
  for (auto& l : lines_.feed(std::string_view(buf, got))) pending_.push_back(decodeLine(l));
  if (pending_.empty()) return std::nullopt;
  ProtoMsg m = std::move(pending_.front());
  pending_.pop_front();
  return m;
}

} // namespace pet
