import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseHelperOutput } from '../../../src/tools/compute/helper'
import { COMPUTE_HELPER } from '../../../src/tools/compute/helper-source'

const PYTHON = process.env.ROO_TEST_PYTHON || 'python'

function pythonWorks(): boolean {
  try {
    const probe = Bun.spawnSync(
      [PYTHON, '-B', '-s', '-c', 'import sympy, numpy, scipy'],
      { stdout: 'ignore', stderr: 'ignore', windowsHide: true },
    )
    return probe.exitCode === 0
  } catch {
    return false
  }
}

const FAKE_PYPLOT = `
import json

rcParams = {}


def _num(value):
    return float(value)


class _Line:
    def __init__(self, x, y):
        self.x = x
        self.y = y

    def get_ydata(self):
        return self.y


class _Axes:
    def __init__(self, fig):
        self.fig = fig
        self.title = None
        self.xlabel = None
        self.ylabel = None
        self.xscale = None
        self.yscale = None
        self.ylim = None
        self.xticks = None
        self.xticklabels = None
        self.lines = []
        self.calls = []

    def set_title(self, text, **kw):
        self.title = str(text)

    def set_xlabel(self, text, **kw):
        self.xlabel = str(text)

    def set_ylabel(self, text, **kw):
        self.ylabel = str(text)

    def set_xscale(self, scale, **kw):
        self.xscale = str(scale)

    def set_yscale(self, scale, **kw):
        self.yscale = str(scale)

    def set_ylim(self, low, high=None, **kw):
        if high is None:
            low, high = low
        self.ylim = [_num(low), _num(high)]

    def get_ylim(self):
        return tuple(self.ylim or (0.0, 1.0))

    def plot(self, x, y, *args, **kw):
        self.lines.append(_Line(x, y))
        self.calls.append({'kind': 'plot', 'label': kw.get('label')})

    def scatter(self, x, y, *args, **kw):
        self.calls.append({'kind': 'scatter', 'label': kw.get('label')})

    def bar(self, x, y, *args, **kw):
        self.calls.append({'kind': 'bar', 'label': kw.get('label')})

    def hist(self, x, *args, **kw):
        self.calls.append({'kind': 'hist', 'label': kw.get('label')})

    def errorbar(self, x, y, *args, **kw):
        self.calls.append({'kind': 'errorbar', 'label': kw.get('label')})

    def axhline(self, *args, **kw):
        pass

    def axvline(self, *args, **kw):
        pass

    def legend(self, *args, **kw):
        pass

    def grid(self, *args, **kw):
        pass

    def set_xticks(self, ticks):
        self.xticks = [float(t) for t in ticks]

    def set_xticklabels(self, labels):
        self.xticklabels = [str(label) for label in labels]

    def get_lines(self):
        return self.lines


class _Figure:
    def __init__(self, ax):
        self.ax = ax

    def savefig(self, path, **kw):
        ax = self.ax
        data = {
            'title': ax.title,
            'xlabel': ax.xlabel,
            'ylabel': ax.ylabel,
            'xscale': ax.xscale,
            'yscale': ax.yscale,
            'ylim': ax.ylim,
            'xticklabels': ax.xticklabels,
            'calls': ax.calls,
            'fonts': list(rcParams.get('font.sans-serif') or []),
            'family': rcParams.get('font.family'),
        }
        with open(path, 'w', encoding='utf-8') as handle:
            json.dump(data, handle)


def subplots(*args, **kw):
    fig = _Figure(None)
    ax = _Axes(fig)
    fig.ax = ax
    return fig, ax


def figure(*args, **kw):
    fig = _Figure(None)
    fig.ax = _Axes(fig)
    return fig


def close(fig=None):
    pass
`

const FAKE_CYCLER = `
class cycler:
    def __init__(self, **kw):
        self.kw = kw
`

interface SavedPlot {
  title: string | null
  xlabel: string | null
  ylabel: string | null
  xscale: string | null
  yscale: string | null
  ylim: number[] | null
  xticklabels: string[] | null
  calls: Array<{ kind: string; label: string | null }>
  fonts: string[]
  family: string | null
}

describe.skipIf(!pythonWorks())('plot helper', () => {
  let root: string
  let fakeDir: string

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'plot-helper-'))
    fakeDir = join(root, 'fake')
    await mkdir(join(fakeDir, 'matplotlib'), { recursive: true })
    await writeFile(
      join(fakeDir, 'matplotlib', '__init__.py'),
      'def use(backend):\n    pass\n',
    )
    await writeFile(join(fakeDir, 'matplotlib', 'pyplot.py'), FAKE_PYPLOT)
    await writeFile(join(fakeDir, 'cycler.py'), FAKE_CYCLER)
  })

  afterAll(async () => {
    await rm(root, { recursive: true, force: true })
  })

  async function runHelper(request: Record<string, unknown>) {
    const start = `import json, sys; sys.path.insert(0, ${JSON.stringify(fakeDir)}); exec(compile(json.loads(sys.stdin.readline()), "compute-helper", "exec"))`
    const proc = Bun.spawn([PYTHON, '-B', '-s', '-X', 'utf8', '-c', start], {
      cwd: root,
      stdin: Buffer.from(
        `${JSON.stringify(COMPUTE_HELPER)}\n${JSON.stringify(request)}`,
        'utf8',
      ),
      stdout: 'pipe',
      stderr: 'pipe',
      windowsHide: true,
    })
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    const code = await proc.exited
    const reply = parseHelperOutput(stdout)
    if (!reply) {
      throw new Error(`helper exited ${code}: ${stderr.slice(-2000)}`)
    }
    if (reply.error) throw new Error(reply.error)
    return reply
  }

  async function savedPlot(
    reply: { files?: string[] },
    index = 0,
  ): Promise<SavedPlot> {
    const files = reply.files ?? []
    expect(files.length).toBeGreaterThan(index)
    return JSON.parse(await readFile(files[index], 'utf8')) as SavedPlot
  }

  it('applies ylim to a data chart', async () => {
    const reply = await runHelper({
      op: 'plot_data',
      kind: 'line',
      series: [{ x: [0, 1, 2], y: [0, 50, 100] }],
      ylim: [0, 10],
      outdir: join(root, 'data-out'),
    })
    const saved = await savedPlot(reply)
    expect(saved.ylim).toEqual([0, 10])
  })

  it('falls back to fonts with Chinese and Japanese glyphs', async () => {
    const reply = await runHelper({
      op: 'plot_data',
      kind: 'bar',
      series: [{ x: ['東京', '大阪'], y: [1, 2] }],
      title: '売上',
      outdir: join(root, 'cjk-out'),
    })
    const saved = await savedPlot(reply)
    expect(saved.title).toBe('売上')
    expect(saved.fonts[0]).toBe('DejaVu Sans')
    const mac = ['Hiragino Sans', 'Arial Unicode MS', 'Apple SD Gothic Neo']
    const windows = ['Microsoft YaHei', 'Yu Gothic', 'Meiryo', 'SimHei']
    const linux = ['Noto Sans CJK JP', 'Noto Sans CJK SC', 'WenQuanYi Zen Hei']
    expect(saved.fonts.some((font) => mac.includes(font))).toBe(true)
    expect(saved.fonts.some((font) => windows.includes(font))).toBe(true)
    expect(saved.fonts.some((font) => linux.includes(font))).toBe(true)
  })

  it('escapes dollar signs that are not maths in labels and titles', async () => {
    const reply = await runHelper({
      op: 'plot_data',
      kind: 'line',
      series: [
        { x: [1, 2], y: [1, 2], label: 'Revenue ($M)' },
        { x: [1, 2], y: [2, 1], label: 'Cost ($M)' },
      ],
      title: 'Revenue ($M) vs Cost ($M)',
      xlabel: 'Year ($)',
      ylabel: 'Price ($ per unit)',
      outdir: join(root, 'dollars-out'),
    })
    const saved = await savedPlot(reply)
    expect(saved.title).toBe('Revenue (\\$M) vs Cost (\\$M)')
    expect(saved.xlabel).toBe('Year (\\$)')
    expect(saved.ylabel).toBe('Price (\\$ per unit)')
    expect(saved.calls.map((call) => call.label)).toEqual([
      'Revenue (\\$M)',
      'Cost (\\$M)',
    ])

    const bars = await runHelper({
      op: 'plot_data',
      kind: 'bar',
      series: [{ x: ['Plan ($5)', 'Plan ($10)'], y: [1, 2] }],
      outdir: join(root, 'bar-dollars-out'),
    })
    const savedBars = await savedPlot(bars)
    expect(savedBars.xticklabels).toEqual(['Plan (\\$5)', 'Plan (\\$10)'])
  })

  it('keeps real maths written between dollar signs', async () => {
    const reply = await runHelper({
      op: 'plot_data',
      kind: 'line',
      series: [{ x: [1, 2], y: [1, 2], label: '$y_1$' }],
      title: 'Growth of $x^2$ and $\\alpha+\\beta$',
      outdir: join(root, 'math-out'),
    })
    const saved = await savedPlot(reply)
    expect(saved.title).toBe('Growth of $x^2$ and $\\alpha+\\beta$')
    expect(saved.calls.map((call) => call.label)).toEqual(['$y_1$'])
  })

  it('tells short maths from prices and prose', async () => {
    const labelsOf = async (labels: string[], name: string) => {
      const reply = await runHelper({
        op: 'plot_data',
        kind: 'bar',
        series: [{ x: labels, y: labels.map((_, index) => index) }],
        outdir: join(root, name),
      })
      return (await savedPlot(reply)).xticklabels
    }
    const maths = [
      '$f(x)$',
      '$v(t)$ in m/s',
      '$P(A|B)$',
      '$P(A and B)$',
      '$x - 1$',
      '$|x|$',
      '$n!$',
      '$(a, b)$',
      '$[0, 1)$',
      "$f'(x)$ and $x^2$",
      '$2 sin x$',
      '$n$th',
      '10$^{-3}$ m',
    ]
    expect(await labelsOf(maths, 'short-maths-out')).toEqual(maths)
    const money = [
      '$5 and $10',
      '$5-$10',
      '$5 to 10$',
      '$5 per user$',
      '$1,000/$2,000',
      'US$ vs A$',
      'US$/t or A$/t',
      'Price ($) and cost ($)',
      '$AAPL vs $MSFT',
      '$user_id and $order_id',
    ]
    expect(await labelsOf(money, 'money-out')).toEqual(
      money.map((label) => label.replaceAll('$', '\\$')),
    )
  })

  it('draws special functions such as erf and gamma', async () => {
    const erf = await runHelper({
      op: 'plot_function',
      functions: ['erf(x)'],
      outdir: join(root, 'erf-out'),
    })
    expect(erf.text).toContain('erf(x)')
    await savedPlot(erf)

    const gamma = await runHelper({
      op: 'plot_function',
      functions: ['gamma(x)'],
      range: [0.1, 5],
      outdir: join(root, 'gamma-out'),
    })
    expect(gamma.text).toContain('gamma(x)')
    await savedPlot(gamma)
  })

  it('applies ylim to a fit plot', async () => {
    const reply = await runHelper({
      op: 'fit',
      x: [0, 1, 2, 3],
      y: [1, 3, 5, 7],
      ylim: [0, 10],
      outdir: join(root, 'fit-out'),
    })
    const saved = await savedPlot(reply)
    expect(saved.ylim).toEqual([0, 10])
  })
})
