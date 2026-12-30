import { appendFile } from 'node:fs/promises'
import { join } from 'node:path'
import { bySel, pointerAway, sendMessage, setWindowViewport, windowTarget, type Pilot, type SceneContext } from '@miorin/dsh-plugin-shots'

const card = bySel('.dshna-card')

const suggestionsFor = ({ pick }: SceneContext) => [
  {
    label: pick('运行文档链接检查', 'Check Markdown links'),
    prompt: pick('运行全仓 Markdown 链接与图片尺寸校验。', 'Run the workspace Markdown link and image dimension checks.'),
    recommended: true,
  },
  {
    label: pick('整理版本变更日志', 'Draft the changelog'),
    prompt: pick('根据本轮提交整理 CHANGELOG 条目。', 'Draft CHANGELOG entries from the commits in this branch.'),
  },
  {
    label: pick('复查深色对比度', 'Review dark-theme contrast'),
    prompt: pick('逐张核对深色主题截图的边框与文字对比度。', 'Verify border and text contrast across the dark-theme screenshots.'),
  },
]

const pilot: Pilot = {
  locales: ['zh', 'en'],
  async seed({ home }) {
    // The mock calls the named tool directly. DSH 0.4.1 defaults to run_code only.
    await appendFile(join(home, 'profiles/web/cordis.patch.yml'), `- id: agent-preset-registry
  config:
    default: standard
    legacyEnabled: true
`)
  },
  model: (context) => ({
    modelName: 'DeepSeek',
    turns: [{
      toolCalls: [{
        name: 'suggest_next_actions',
        arguments: JSON.stringify({
          context: context.pick(
            '深浅色主题截图已对齐，接下来可以校验文档链接或整理变更日志。',
            'Light and dark theme screenshots match; validate documentation links or draft the changelog next.',
          ),
          suggestions: suggestionsFor(context),
        }),
      }],
      reply: context.pick(
        '界面与深浅色截图均已核对通过，可以从下方挑一步继续。',
        'Interface and theme screenshots are verified. Pick a next step below whenever you are ready.',
      ),
    }],
  }),
  scenes: [{
    id: 'window',
    explicit: true,
    async capture(page, context) {
      await setWindowViewport(page)
      const prompt = context.pick(
        '深浅色主题截图都已经核对完毕，下一步做什么？',
        'Light and dark theme screenshots are verified. What should we do next?',
      )
      if (!await page.eval(`Boolean(${card})`)) {
        await sendMessage(page, prompt, context.locale)
      }
      const expectedLabels = suggestionsFor(context).map(item => item.label)
      const witness = await page.waitFor(`(() => {
        const el = ${card}
        if (!el) return false
        const rect = el.getBoundingClientRect()
        const chips = [...el.querySelectorAll('.dshna-chip')]
        const labels = chips.map(chip => chip.querySelector('.dshna-chip-label')?.innerText.trim())
        const recommended = el.querySelector('.dshna-chip[data-recommended]')
        if (chips.length !== 3 || !recommended || rect.top < 0 || rect.bottom > innerHeight) return false
        if (JSON.stringify(labels) !== ${JSON.stringify(JSON.stringify(expectedLabels))}) return false
        return { labels, hasRecommended: true }
      })()`, 30_000)
      await pointerAway(page)
      await page.eval('document.activeElement?.blur?.()')
      return windowTarget(witness)
    },
  }],
}

export default pilot
