// Runs the panel against a mocked worker request so the whole UI renders without Orca's CLI.
import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import { sampleReport } from './fixtures'

test('shows the score, doc-grounded dimensions, optional capabilities and recommendations', async () => {
  const report = sampleReport()
  const host = mockHost({
    requests: {
      'usage.get': report,
      'usage.refresh': report
    }
  })
  const view = await mount(panel, { host })

  assert.ok(view.find({ text: new RegExp(`${report.score} / 100`) }), 'score shown')
  assert.ok(view.find({ label: /工作区隔离/ }), 'isolation card shown')
  assert.ok(view.find({ label: /Agent 监督/ }), 'supervision card shown')
  assert.ok(view.find({ label: /评审与交付/ }), 'delivery card shown')
  assert.ok(view.find({ label: /可复现配置/ }), 'setup card shown')
  assert.ok(view.find({ label: /检查点与清理/ }), 'hygiene card shown')
  assert.ok(view.find({ text: '可选能力与扩展（不计分）' }), 'optional capabilities heading shown')
  assert.ok(view.find({ text: /定时自动化/ }), 'optional capability shown')
  assert.ok(view.find({ text: 'Worktrees' }), 'official doc link shown')
  assert.ok(view.find({ text: '改进建议' }), 'recommendations heading shown')
  assert.ok(view.find({ label: '值得表扬' }), 'wins card shown')

  await view.press({ text: '重新扫描' })
  assert.ok(view.find({ text: new RegExp(`${report.score} / 100`) }), 'score shown')
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('shows a data-gap state when the score is withheld', async () => {
  const report = {
    ...sampleReport(),
    score: null,
    grade: 'NA' as const,
    gradeLabel: '数据不完整',
    confidence: 'partial' as const,
    headline: '部分数据缺失，暂不评分；先处理下方提示。'
  }
  const host = mockHost({
    requests: {
      'usage.get': report,
      'usage.refresh': report
    }
  })
  const view = await mount(panel, { host })

  assert.ok(view.find({ text: '— / 100' }), 'data-gap score shown')
  assert.ok(view.find({ text: /部分数据/ }), 'confidence shown')
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('does not call usage healthy when the score is withheld and no advice exists', async () => {
  const report = {
    ...sampleReport(),
    score: null,
    grade: 'NA' as const,
    gradeLabel: '数据不完整',
    confidence: 'partial' as const,
    headline: '部分数据缺失，暂不评分；先处理下方提示。',
    recommendations: [],
    wins: []
  }
  const host = mockHost({
    requests: {
      'usage.get': report,
      'usage.refresh': report
    }
  })
  const view = await mount(panel, { host })

  assert.ok(view.find({ label: '暂不评分' }), 'data-gap empty state shown')
  assert.ok(!view.find({ text: '当前没有未满足的核心标准' }), 'healthy claim withheld')
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})
