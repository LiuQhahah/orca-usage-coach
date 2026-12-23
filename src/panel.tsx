// The Usage Coach panel: one doc-grounded score, five dimensions with criteria and citations,
// informational optional capabilities, evidence and next actions.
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
  Link,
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
import type {
  CriterionStatus,
  OptionalCapability,
  Recommendation,
  Severity,
  UsageReport
} from './protocol'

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
  if (id === 'isolation') return '工作区隔离'
  if (id === 'supervision') return 'Agent 监督'
  if (id === 'delivery') return '评审与交付'
  if (id === 'setup') return '可复现配置'
  if (id === 'hygiene') return '检查点与清理'
  return '可选能力（不计分）'
}

function criterionStatusLabel(status: CriterionStatus): string {
  if (status === 'met') return '满足'
  if (status === 'partial') return '部分满足'
  if (status === 'unmet') return '未满足'
  return '不适用'
}

function criterionTone(
  status: CriterionStatus
): 'success' | 'warning' | 'danger' | 'neutral' {
  if (status === 'met') return 'success'
  if (status === 'partial') return 'warning'
  if (status === 'unmet') return 'danger'
  return 'neutral'
}

function optionalStatusLabel(capability: OptionalCapability): string {
  if (capability.status === 'configured') return '已配置'
  if (capability.status === 'unknown') return '数据不可用'
  return '未配置'
}

function optionalTone(
  capability: OptionalCapability
): 'success' | 'accent' | 'warning' | 'neutral' {
  if (capability.status === 'configured') return capability.warning ? 'warning' : 'accent'
  if (capability.status === 'unknown') return 'warning'
  return 'neutral'
}

function formatPoints(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1)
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
            ? '总分缺失，暂不估算改善分数'
            : item.points > 0
              ? `预计可改善综合分 +${item.points}`
              : '可选能力 · 不计分'}
        </Text>
        <Text muted size="xs">
          <Link href={item.doc.url}>{item.doc.title}</Link>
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
          正在通过 Orca CLI 读取工作区、Agent、hooks 与仓库配置…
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
            按 Orca 官方文档的核心工作流 rubric，从五个维度打分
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
        <Heading level={2}>五个维度</Heading>
        <Text muted size="xs">
          每条标准都对应 Orca 官方文档；最近实践按 14 天窗口评估，清理类标准检查全部未归档工作区。
        </Text>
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
                {dimension.score !== null ? (
                  dimension.criteria.map((item) => (
                    <Stack key={item.id} gap="none">
                      <Row gap="xs" align="center" wrap>
                        <Badge tone={criterionTone(item.status)}>
                          {criterionStatusLabel(item.status)}
                        </Badge>
                        <Text size="xs">{item.label}</Text>
                      </Row>
                      <Text muted size="xs">
                        {item.status === 'not-applicable'
                          ? '不计入分母'
                          : `${formatPoints(item.earned)} / ${item.points} 分`}{' '}
                        · {item.evidence}
                      </Text>
                      <Text muted size="xs">
                        <Link href={item.doc.url}>{item.doc.title}</Link>
                      </Text>
                    </Stack>
                  ))
                ) : (
                  <Text muted size="xs">
                    数据缺口导致本维度未评分，不能用“不适用”代替。
                  </Text>
                )}
                <Row gap="xs" wrap>
                  {dimension.docs.map((doc) => (
                    <Text key={doc.url} muted size="xs">
                      <Link href={doc.url}>{doc.title}</Link>
                    </Text>
                  ))}
                </Row>
              </Stack>
            </Card>
          ))}
        </Grid>
      </Stack>

      <Stack gap="sm">
        <Heading level={2}>可选能力与扩展（不计分）</Heading>
        <Text muted size="xs">
          Automations、MCP、Bots、Orchestration、远程主机和插件是官方可选/实验能力；未使用不扣分，配置问题只作为建议与提醒。
        </Text>
        <Grid columns={2} gap="sm">
          {current.optionalCapabilities.map((capability) => (
            <Card key={capability.id} title={capability.label}>
              <Stack gap="xs">
                <Badge tone={optionalTone(capability)}>
                  {optionalStatusLabel(capability)}
                </Badge>
                <Text size="xs">{capability.summary}</Text>
                {capability.warning ? (
                  <Text tone="warning" size="xs">
                    {capability.warning}
                  </Text>
                ) : null}
                <Text muted size="xs">
                  <Link href={capability.doc.url}>{capability.doc.title}</Link>
                </Text>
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
        <Callout tone="success" title="当前没有未满足的核心标准">
          继续按官方核心流程使用 Orca。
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
