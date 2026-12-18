// Runs the panel against a mocked worker request so the whole UI renders without Orca's CLI.
import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import { sampleReport } from './fixtures'

test('shows the score, dimensions and recommendations', async () => {
  const report = sampleReport()
  const host = mockHost({
    requests: {
      'usage.get': report,
      'usage.refresh': report
    }
  })
  const view = await mount(panel, { host })

  assert.ok(view.find({ text: new RegExp(`${report.score} / 100`) }), 'score shown')
  assert.ok(view.find({ label: /工作区隔离/ }), 'dimension card shown')
  assert.ok(view.find({ label: /工作流编排/ }), 'workflow dimension card shown')
  assert.ok(view.find({ text: '工作流画像' }), 'workflow profile shown')
  assert.ok(view.find({ text: /串行 Pipeline/ }), 'workflow pattern shown')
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
  assert.ok(!view.find({ text: '当前使用方式很健康' }), 'healthy claim withheld')
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})
