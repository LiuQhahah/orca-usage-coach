// The Usage Coach panel: one score, six dimensions, a workflow profile, evidence and next actions.
import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  Collapsible,
  EmptyState,
  Grid,
  Heading,
  KeyValue,
  List,
  ListItem,
  plugin,
  Progress,
  read,
  RelativeTime,
  Row,
  set,
  Spinner,
  Stack,
  Text,
  type PanelContext
} from 'orca'
import type { Recommendation, Severity, UsageReport, WorkflowPattern } from './protocol'

const report = atom<UsageReport | null>(null)
const loading = atom(true)
const error = atom<string | null>(null)

function messageOf(value: unknown): string {
  return value instanceof Error ? value.message : String(value)
}

async function scan(force: boolean): Promise<void> {
  set(loading, true)
  set(error, null)
  try {
    const answer = force ? await plugin.request('usage.refresh') : await plugin.request('usage.get')
    set(report, answer)
  } catch (reason) {
    set(error, messageOf(reason))
  } finally {
    set(loading, false)
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('usage.changed', (payload) => {
      set(report, payload.report)
      set(loading, false)
    })
  )
  void scan(false)
}

function gradeTone(grade: UsageReport['grade']): 'success' | 'accent' | 'warning' | 'danger' {
  if (grade === 'NA') return 'warning'
  if (grade === 'A') return 'success'
  if (grade === 'B') return 'accent'
  if (grade === 'C') return 'warning'
  return 'danger'
}

function confidenceLabel(confidence: UsageReport['confidence']): string {
  if (confidence === 'complete') return '数据完整'
  if (confidence === 'partial') return '部分数据'
  return '数据不足'
}

function severityLabel(severity: Severity): string {
  return severity === 'critical'
    ? '紧急'
    : severity === 'high'
      ? '高'
      : severity === 'medium'
        ? '中'
        : '低'
}

function dimensionLabel(id: Recommendation['dimension']): string {
  if (id === 'workspace') return '工作区隔离'
  if (id === 'agents') return 'Agent 协作'
  if (id === 'workflows') return '工作流编排'
  if (id === 'automations') return '自动化可靠性'
  if (id === 'infrastructure') return '配置与集成'
  return '日常整理'
}

function workflowStatusLabel(workflow: WorkflowPattern): string {
  if (workflow.status === 'detected') return `${workflow.count} 项`
  if (workflow.status === 'unknown') return '数据不可用'
  return '未检测到'
}

function workflowBadgeLabel(workflow: WorkflowPattern): string {
  if (workflow.status === 'detected') return '已识别'
  if (workflow.status === 'unknown') return '数据缺口'
  return '未发现'
}

function severityTone(severity: Severity): 'danger' | 'warning' | 'accent' | 'neutral' {
  return severity === 'critical' || severity === 'high'
    ? 'danger'
    : severity === 'medium'
      ? 'warning'
      : 'neutral'
}

function RecommendationView({ item, index }: { item: Recommendation; index: number }) {
  return (
    <Collapsible
      title={`${severityLabel(item.severity)} · ${item.title}`}
      defaultOpen={index < 2}
    >
      <Stack gap="xs">
        <Row gap="xs" align="center">
          <Badge tone={severityTone(item.severity)}>{severityLabel(item.severity)}</Badge>
          <Text muted size="xs">
            {dimensionLabel(item.dimension)}
          </Text>
        </Row>
        <Text size="sm">{item.detail}</Text>
        <Text muted size="xs">
          下一步
        </Text>
        <Text size="sm">{item.action}</Text>
        <Text muted size="xs">
          {item.points === null
            ? '数据不足，暂不估算可改善分数'
            : `预计可改善综合分 +${item.points}`}
        </Text>
      </Stack>
    </Collapsible>
  )
}

export default function Panel() {
  const current = read(report)
  const busy = read(loading)
  const failure = read(error)

  if (!current && busy) {
    return (
      <Stack gap="md">
        <Heading level={1}>Orca 使用体检</Heading>
        <Spinner label="扫描 Orca 使用情况" />
        <Text muted size="sm">
          正在通过 Orca CLI 读取工作区、agent、自动化和插件状态…
        </Text>
      </Stack>
    )
  }

  if (!current) {
    return (
      <Stack gap="md">
        <Heading level={1}>Orca 使用体检</Heading>
        <EmptyState
          title={failure ? '还没拿到使用数据' : '还没有扫描结果'}
          description={failure ?? '点击扫描，读取本机 Orca 的使用情况。'}
        />
        <Row gap="xs">
          <Button onPress={() => void scan(true)} disabled={busy}>
            开始扫描
          </Button>
        </Row>
      </Stack>
    )
  }

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Stack gap="xs">
          <Heading level={1}>Orca 使用体检</Heading>
          <Text muted size="xs">
            从工作区、agent、工作流、自动化、配置和整理六个维度打分
          </Text>
        </Stack>
        <Button variant="outline" size="sm" onPress={() => void scan(true)} disabled={busy}>
          {busy ? '扫描中…' : '重新扫描'}
        </Button>
      </Row>

      {failure ? (
        <Callout tone="danger" title="刷新失败">
          {failure}
        </Callout>
      ) : null}

      <Card>
        <Row justify="between" align="center">
          <Stack gap="xs">
            <Text muted size="xs">
              综合评分
            </Text>
            <Heading level={2}>
              {current.score === null ? '— / 100' : `${current.score} / 100`}
            </Heading>
          </Stack>
          <Stack gap="xs" align="end">
            <Badge tone={gradeTone(current.grade)}>
              {current.grade} · {current.gradeLabel}
            </Badge>
            <Text muted size="xs">
              置信度：{confidenceLabel(current.confidence)}
            </Text>
          </Stack>
        </Row>
        <Text muted size="sm">
          {current.headline}
        </Text>
      </Card>

      <Stack gap="sm">
        <Heading level={2}>六个维度</Heading>
        <Grid columns={2} gap="sm">
          {current.dimensions.map((dimension) => (
            <Card
              key={dimension.id}
              title={`${dimension.label} · ${dimension.score === null ? '未评分' : dimension.score}`}
            >
              <Stack gap="xs">
                {dimension.score !== null ? (
                  <Progress
                    label={`${dimension.label} ${dimension.score} 分`}
                    labelHidden
                    value={dimension.score}
                  />
                ) : null}
                <Text muted size="xs">
                  权重 {dimension.weight}%
                </Text>
                <Text size="xs">{dimension.summary}</Text>
                {dimension.findings.map((finding) => (
                  <Text key={finding.id} muted size="xs">
                    −{finding.points} · {finding.label}
                  </Text>
                ))}
              </Stack>
            </Card>
          ))}
        </Grid>
      </Stack>

      <Stack gap="sm">
        <Heading level={2}>工作流画像</Heading>
        <Text muted size="xs">
          基于工作区、Agent 会话、Bot、Orca 编排记录和本地工作流产物识别；使用更多模式不等于更好。
        </Text>
        <Grid columns={2} gap="sm">
          {current.workflows.map((workflow) => (
            <Card
              key={workflow.id}
              title={`${workflow.label} · ${workflowStatusLabel(workflow)}`}
            >
              <Stack gap="xs">
                <Badge
                  tone={
                    workflow.status === 'detected'
                      ? 'success'
                      : workflow.status === 'unknown'
                        ? 'warning'
                        : 'neutral'
                  }
                >
                  {workflowBadgeLabel(workflow)}
                </Badge>
                <Text size="xs">{workflow.summary}</Text>
                {workflow.evidence.map((line, index) => (
                  <Text key={`${line}-${index}`} muted size="xs">
                    {line}
                  </Text>
                ))}
              </Stack>
            </Card>
          ))}
        </Grid>
      </Stack>

      {current.recommendations.length > 0 ? (
        <Stack gap="sm">
          <Heading level={2}>改进建议</Heading>
          <Stack gap="none">
            {current.recommendations.map((item, index) => (
              <RecommendationView key={item.id} item={item} index={index} />
            ))}
          </Stack>
        </Stack>
      ) : current.score === null ? (
        <Callout tone="warning" title="暂不评分">
          数据不足或不完整，先处理下方提示。
        </Callout>
      ) : (
        <Callout tone="success" title="没有发现明显问题">
          当前使用方式很健康，继续保持。
        </Callout>
      )}

      {current.wins.length > 0 ? (
        <Card title="值得表扬">
          <List label="值得表扬">
            {current.wins.map((win) => (
              <ListItem key={win} title={win} icon="check" />
            ))}
          </List>
        </Card>
      ) : null}

      <Card title="关键信号">
        <KeyValue
          items={current.metrics.map((metric) => ({
            label: metric.label,
            value: metric.value
          }))}
        />
      </Card>

      {current.warnings.length > 0 ? (
        <Callout tone="warning" title="部分数据缺失">
          {current.warnings.join('；')}
        </Callout>
      ) : null}

      <Row justify="between" align="center">
        <Text muted size="xs">
          上次扫描于 <RelativeTime at={current.generatedAt} />
        </Text>
        <Text muted size="xs">
          {current.recommendations.length} 条建议
        </Text>
      </Row>
    </Stack>
  )
}
