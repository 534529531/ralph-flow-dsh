import { spawn, execFile, type ChildProcess } from "node:child_process";

export type ProgramResult = { kind: "passed" | "failed" | "infra"; reason: string };

/** npm 等入口会再拉起测试进程。取消时清理整组，避免遗留进程继续改写项目。 */
function stopTree(child: ChildProcess): void {
  if (!child.pid) return;
  if (process.platform === "win32") {
    execFile("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }, error => {
      if (error) child.kill();
    });
  } else {
    try { process.kill(-child.pid, "SIGKILL"); }
    catch { child.kill("SIGKILL"); }
  }
}

/** 只保留两个输出流合计的尾部。按流解码，避免截断跨块的 UTF-8 字符。 */
export async function runProgram(argv: string[], cwd: string, signal: AbortSignal, timeoutSeconds = 600): Promise<ProgramResult> {
  const limit = 4000;
  const label = JSON.stringify(argv);
  try {
    signal.throwIfAborted();
    const child = spawn(argv[0], argv.slice(1), {
      cwd, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32", windowsHide: true,
    });
    let timedOut = false;
    const stop = () => {
      stopTree(child);
      child.stdout.destroy();
      child.stderr.destroy();
    };
    let timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutSeconds * 1000);
    signal.addEventListener("abort", stop, { once: true });
    let tail = "";
    let truncated = false;
    // 一个 Unicode 码点最多占两个 UTF-16 码元。只在退出时按码点截一次。
    const append = (chunk: string) => {
      truncated ||= tail.length + chunk.length > 2 * limit;
      tail = (tail + chunk).slice(-2 * limit);
    };
    child.stdout.setEncoding("utf8").on("data", append);
    child.stderr.setEncoding("utf8").on("data", append);
    return await new Promise<ProgramResult>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", () => {
        // 入口已经退出，继承管道的子进程仍可能阻止 close。只给输出流有限的收尾时间。
        clearTimeout(timer);
        timer = setTimeout(() => {
          child.stdout.destroy();
          child.stderr.destroy();
        }, 250);
      });
      child.once("close", (code, exitSignal) => {
        if (timedOut) return resolve({ kind: "infra", reason: `程序验证超时（${timeoutSeconds} 秒）：${label}` });
        if (code === 0) return resolve({ kind: "passed", reason: "程序验证通过，退出码 0" });
        const detail = exitSignal ? `收到信号 ${exitSignal}` : `退出码 ${code}`;
        const chars = Array.from(tail);
        truncated ||= chars.length > limit;
        const output = tail ? `\n程序输出${truncated ? "（已截断，保留末尾）" : ""}：\n${chars.slice(-limit).join("")}` : "";
        resolve({ kind: code === null ? "infra" : "failed", reason: `程序验证 ${label}，${detail}${output}` });
      });
    }).finally(() => {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
    });
  } catch (e) {
    return { kind: "infra", reason: `无法启动程序验证 ${label}（工作目录 ${cwd}）：${e instanceof Error ? e.message : String(e)}` };
  }
}
