"""Desktop entry point for the existing listening helper."""
import os
import re
import tkinter as tk
from pathlib import Path
from tkinter import ttk, messagebox

ROOT = Path(__file__).resolve().parents[1]
os.environ["TEMP"] = os.environ["TMP"] = str(ROOT / "data/tmp")
os.environ["PYTHONUTF8"] = "1"

from concurrent.futures import ThreadPoolExecutor
from tkinter import filedialog, simpledialog
from .translate_srt import translate
from .local_audio import prepare_local_audio
from . import desktop_key
from .native_host import dispatch_request
from .task_store import ACTIVE_STATES


class Downloader:
    def __init__(self, root):
        self.root = root
        root.title("精听下载助手")
        root.iconbitmap(str(ROOT / "extension/icons/listening.ico"))
        root.resizable(False, False)
        root.configure(bg="#f4f7fa")
        root.option_add("*Font", "{Microsoft YaHei UI} 10")
        panel = tk.Frame(root, bg="white", padx=24, pady=22)
        panel.pack(padx=14, pady=14)
        panel.columnconfigure(0, minsize=410)

        def label(text, row, **kwargs):
            widget = tk.Label(panel, text=text, bg="white", anchor="w",
                              justify="left", wraplength=490, **kwargs)
            widget.grid(row=row, column=0, columnspan=2, sticky="ew", pady=5)
            return widget

        label("下载精听材料", 0, font=("Microsoft YaHei UI", 16, "bold"), fg="#17324b")
        label("B 站或 YouTube 视频网址", 1, fg="#47596c")
        self.entry = ttk.Entry(panel, width=46)
        self.entry.grid(row=2, column=0, sticky="ew", ipady=5)
        ttk.Button(panel, text="粘贴", command=self.paste).grid(row=2, column=1, padx=(8, 0))
        self.prefs = ROOT / "data/desktop-mode.txt"
        mode = self.prefs.read_text(encoding="utf8").strip() if self.prefs.exists() else "audio"
        self.sub = tk.BooleanVar(value=mode in ("english", "bilingual"))
        self.auto = tk.BooleanVar(value=mode == "bilingual")
        options = tk.Frame(panel, bg="white")
        options.grid(row=3, column=0, columnspan=2, sticky="w", pady=10)
        tk.Checkbutton(options, text="生成英文字幕", bg="white", variable=self.sub,
                       command=self.save_sub).pack(side="left")
        tk.Checkbutton(options, text="自动翻译成双语字幕（DeepSeek 按量计费）",
                       bg="white", variable=self.auto, command=self.save_auto).pack(side="left")
        self.start = tk.Button(panel, text="下载音频", bg="#09695e", fg="white",
                               relief="flat", pady=7, command=self.download)
        self.start.grid(row=4, column=0, sticky="ew")
        self.cancel = ttk.Button(panel, text="取消任务", command=self.stop)
        self.cancel.grid(row=4, column=1, padx=(8, 0))
        self.progress = ttk.Progressbar(panel)
        self.progress.grid(row=5, column=0, columnspan=2, sticky="ew", pady=(16, 4))
        self.status = label("", 6, fg="#234457")
        self.folder = ttk.Button(panel, command=self.open_folder)
        self.folder.grid(row=7, column=0, columnspan=2, sticky="w", pady=(10, 0))
        self.active = None
        self.pool = ThreadPoolExecutor(max_workers=1)
        self.translate_button = ttk.Button(panel, text="翻译英文 SRT → 双语字幕（DeepSeek）", command=self.translate_file)
        self.translate_button.grid(row=8, column=0, columnspan=2, sticky="ew", pady=(10,0))
        self.key_button = ttk.Button(panel, text="设置 DeepSeek 密钥", command=self.set_key)
        self.key_button.grid(row=9, column=0, sticky="w", pady=(10, 0))
        self.clear_button = ttk.Button(panel, text="清除密钥", command=self.clear_key)
        self.clear_button.grid(row=9, column=1, pady=(10, 0))
        try:
            self.key_state(bool(desktop_key.load()))
        except OSError:
            self.status.config(text="无法访问 Windows 凭据管理器")
        self.local_button = ttk.Button(panel, text="导入本地音频并翻译", command=self.import_audio)
        self.local_button.grid(row=10, column=0, columnspan=2, sticky="ew", pady=(10, 0))
        self.entry.bind("<Return>", lambda event: self.start.invoke())
        self.entry.focus_set()
        self.poll()

    def save_sub(self):
        if not self.sub.get():
            self.auto.set(False)
        self.save_mode()

    def save_auto(self):
        if self.auto.get():
            self.sub.set(True)
        self.save_mode()

    def save_mode(self):
        mode = "bilingual" if self.auto.get() else "english" if self.sub.get() else "audio"
        tmp = self.prefs.with_suffix(f".{os.getpid()}.tmp")
        try:
            tmp.write_text(mode, encoding="utf8")
            tmp.replace(self.prefs)
        except OSError:
            messagebox.showerror("保存失败", "本次选择仅在当前窗口生效。")

    def key_state(self, saved):
        self.key_button.config(text="更换 DeepSeek 密钥" if saved else "设置 DeepSeek 密钥")
        self.clear_button.config(state="normal" if saved else "disabled")

    def set_key(self):
        key = simpledialog.askstring("DeepSeek API", "输入 API Key，保存到当前 Windows 账户的凭据管理器",
                                     show="*", parent=self.root)
        if not key or not key.strip():
            return None
        key = key.strip()
        if not key.isascii() or not key.isprintable() or " " in key:
            messagebox.showerror("密钥格式错误", "请只粘贴 API Key。")
            return None
        try:
            desktop_key.save(key)
        except OSError:
            messagebox.showerror("保存失败", "请检查 Windows 凭据管理器是否可用。")
            return None
        self.key_state(True)
        return key

    def clear_key(self):
        if not messagebox.askyesno("清除密钥", "清除本机保存的 DeepSeek 密钥？"):
            return
        try:
            desktop_key.clear()
        except OSError:
            messagebox.showerror("清除失败", "请检查 Windows 凭据管理器。")
            return
        self.key_state(False)

    def import_audio(self):
        source = filedialog.askopenfilename(
            initialdir=self.output, filetypes=[("音频文件", "*.m4a *.mp3 *.wav *.flac *.ogg *.aac *.opus *.wma")])
        if not source:
            return
        try:
            key = desktop_key.load() or os.getenv("DEEPSEEK_API_KEY") or self.set_key()
        except OSError:
            messagebox.showerror("读取失败", "请检查 Windows 凭据管理器。")
            return
        if not key:
            return
        if not messagebox.askokcancel("导入本地音频", "本机识别英文，随后将字幕文本发送至 DeepSeek 翻译，按 API 用量计费。继续吗？"):
            return
        self.local_button.config(state="disabled", text="正在识别并翻译，请保持窗口打开…")
        self.translate_button.config(state="disabled")
        self.translation = self.pool.submit(prepare_local_audio, Path(source), self.output, key.strip())
        self.root.after(300, self.check_translation)

    def translate_file(self):
        source = filedialog.askopenfilename(initialdir=self.output, filetypes=[("英文字幕", "*.srt")])
        if not source:
            return
        try:
            key = desktop_key.load() or os.getenv("DEEPSEEK_API_KEY") or self.set_key()
        except OSError:
            messagebox.showerror("读取失败", "请检查 Windows 凭据管理器。")
            return
        if not key or not key.strip():
            return
        if not messagebox.askokcancel("翻译英文字幕", f"将《{Path(source).name}》的字幕文本发送至 DeepSeek，按 API 用量计费。继续吗？"):
            return
        self.translate_button.config(state="disabled", text="翻译中，请保持窗口打开…")
        self.local_button.config(state="disabled")
        self.translation = self.pool.submit(translate, Path(source), key.strip())
        self.root.after(300, self.check_translation)

    def check_translation(self):
        if not self.translation.done():
            self.root.after(300, self.check_translation)
            return
        self.local_button.config(state="normal", text="导入本地音频并翻译")
        self.translate_button.config(state="normal", text="翻译英文 SRT → 双语字幕（DeepSeek）")
        try:
            dest = self.translation.result()
        except (FileExistsError, ValueError) as exc:
            messagebox.showerror("翻译失败", str(exc))
        except Exception:
            messagebox.showerror("翻译失败", "请检查 API Key、余额、网络和文件权限。")
        else:
            self.local_result_folder = self.material_folder = dest.parent
            messagebox.showinfo("翻译完成", f"双语字幕已保存到\n{dest}")
        finally:
            self.translation = None

    def paste(self):
        try:
            text = self.root.clipboard_get()
        except tk.TclError:
            messagebox.showinfo("粘贴", "请先复制视频链接。")
            return
        self.entry.delete(0, "end")
        self.entry.insert(0, text.strip())

    def download(self):
        raw = self.entry.get().strip()
        link = re.search(r'https://[^\s<>"【】]+', raw, re.I)
        url = link.group().rstrip("。），,）)") if link else raw
        try:
            if self.auto.get() and not (desktop_key.load() or os.getenv("DEEPSEEK_API_KEY") or self.set_key()):
                return
            result = dispatch_request(dict(action="start_task", url=url,
                mode="audio_and_srt" if self.sub.get() else "audio"), auto_translate=self.auto.get())
            if not result["ok"]:
                raise ValueError(result["error"])
            self.local_result_folder = None
            self.active = result["task"]["task_id"]
            self.start.config(state="disabled")
            self.status.config(text="正在准备下载…")
        except Exception as exc:
            messagebox.showerror("无法下载", str(exc))

    def stop(self):
        if self.active:
            dispatch_request(dict(action="cancel_task", task_id=self.active))
            self.cancel.config(state="disabled")

    def open_folder(self):
        self.output.mkdir(parents=True, exist_ok=True)
        os.startfile(self.material_folder)

    def poll(self):
        try:
            state = dispatch_request(dict(action="get_status", task_id=self.active))
            task = state.get("active_task") or state.get("task") or {}
            self.active = task.get("task_id") if task.get("status") in ACTIVE_STATES else None
            self.start.config(state="disabled" if self.active else "normal")
            self.cancel.config(state="normal" if self.active else "disabled")
            self.output = Path(state["config"]["output_dir"])
            audio = task.get("audio_path")
            recent = Path(audio).parent if audio and Path(audio).is_file() else self.output
            self.material_folder = getattr(self, "local_result_folder", None) or recent
            self.folder.config(text="打开材料文件夹   " + self.material_folder.name)
            self.progress["value"] = task.get("progress") or 0
            title = task.get("title") or task.get("video_id") or ""
            detail = task.get("error") or task.get("stage_label") or "等待粘贴链接"
            prefix = "最近任务 · " if task and not self.active else ""
            self.status.config(text=prefix + detail + "  " + title[:52])
        except Exception as exc:
            self.status.config(text=str(exc))
        finally:
            self.root.after(1000 if self.active else 2500, self.poll)


if __name__ == "__main__":
    window = tk.Tk()
    Downloader(window)
    window.mainloop()

