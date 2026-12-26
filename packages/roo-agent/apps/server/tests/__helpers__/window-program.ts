import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const COMPILER = join(
  process.env.SystemRoot ?? 'C:\\Windows',
  'Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe',
)

/** Windows comes with this compiler; without it the tests cannot run. */
export const canBuildWindowProgram =
  process.platform === 'win32' && existsSync(COMPILER)

export const WINDOW_PROGRAM = 'roo-test-window.exe'

// The window is there for Windows, but fully transparent, one pixel small,
// not in the taskbar, and it never takes the focus. It writes to its output,
// which ends a program that nobody reads from, and closes by itself.
const SOURCE = `
using System;
using System.Drawing;
using System.Windows.Forms;
class TestWindow : Form {
  protected override bool ShowWithoutActivation { get { return true; } }
  protected override CreateParams CreateParams { get {
    CreateParams p = base.CreateParams;
    p.ExStyle |= 0x08000000 | 0x80 | 0x20;
    return p;
  } }
  TestWindow(int seconds) {
    Opacity = 0; ShowInTaskbar = false; FormBorderStyle = FormBorderStyle.None;
    StartPosition = FormStartPosition.Manual; Location = new Point(0, 0);
    Size = new Size(1, 1);
    Timer t = new Timer(); t.Interval = 100; int ticks = 0;
    t.Tick += delegate {
      Console.Out.WriteLine("tick"); Console.Out.Flush();
      if (++ticks >= seconds * 10) Close();
    };
    t.Start();
  }
  static int Main(string[] args) {
    try { Application.SetUnhandledExceptionMode(UnhandledExceptionMode.ThrowException);
      Application.Run(new TestWindow(int.Parse(args[0]))); return 0;
    } catch (Exception) { return 1; }
  }
}`

/** Builds the program in a new folder and returns its path. */
export function buildWindowProgram(): string {
  const folder = mkdtempSync(join(tmpdir(), 'roo-test-window-'))
  const source = join(folder, 'window.cs')
  const program = join(folder, WINDOW_PROGRAM)
  writeFileSync(source, SOURCE)
  const built = Bun.spawnSync(
    [
      COMPILER,
      '/nologo',
      '/target:winexe',
      '/r:System.Windows.Forms.dll,System.Drawing.dll',
      `/out:${program}`,
      source,
    ],
    { windowsHide: true },
  )
  if (built.exitCode !== 0) throw new Error(built.stdout.toString())
  return program
}
