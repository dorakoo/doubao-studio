/**
 * src/components/Toolbar.tsx
 * 顶部工具栏
 *
 * 包含：
 * - 应用标题「豆包工作室」
 * - 窗口控制按钮（最小化/最大化/关闭）
 * - 全局操作：全部暂停/继续、批量下载产物
 */

import React from 'react';
import { FREE_FAST_ONLY } from '../utils/freeFastPolicy';
import {
  MinusOutlined,
  BorderOutlined,
  CloseOutlined,
  PauseCircleOutlined,
  PlayCircleOutlined,
  DownloadOutlined,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
  HistoryOutlined,
  MoreOutlined,
  AppstoreOutlined,
} from '@ant-design/icons';
import { Descriptions, Dropdown, message, Modal, Progress, Tooltip } from 'antd';
import type { MenuProps } from 'antd';
import { useTaskStore } from '../store/useTaskStore';
import { SettingsModal } from './SettingsModal';
import { OutputPreviewModal } from './OutputPreviewModal';
import type { OutputItem, OutputScopeSummary } from './OutputPreviewModal';
import { DownloadQueueModal } from './DownloadQueueModal';
import type { AdapterSelfCheckReport, DownloadJob } from '../types';
import { useAccountStore } from '../store/useAccountStore';
import { ArtifactCenterModal } from './ArtifactCenterModal';
import { BatchManagerModal } from './BatchManagerModal';
import { installAdapterBundle, rollbackAdapterBundle } from '../automation/doubaoAdapter';
import { ProjectSwitcher } from './ProjectSwitcher';
import { LogCenterModal } from './LogCenterModal';
import { ProjectOverviewModal } from './ProjectOverviewModal';
import { useProjectStore } from '../store/useProjectStore';
import { calculatePlatformSuccessRate, getPlatformTaskStats } from '../utils/taskStats';

interface ToolbarProps {
  sidebarCollapsed: boolean;
  onToggleSidebar: () => void;
}

export const Toolbar: React.FC<ToolbarProps> = ({ sidebarCollapsed, onToggleSidebar }) => {
  const { tasks, schedulerPaused, batchPause, resumeAll } = useTaskStore();
  const activeProjectId = useProjectStore((state) => state.activeProjectId);
  const accounts = useAccountStore((state) => state.accounts);
  const [settingsOpen, setSettingsOpen] = React.useState(false);
  const [previewOpen, setPreviewOpen] = React.useState(false);
  const [completedOutputs, setCompletedOutputs] = React.useState<OutputItem[]>([]);
  const [previewScope, setPreviewScope] = React.useState<OutputScopeSummary | undefined>(undefined);
  const [downloadQueueOpen, setDownloadQueueOpen] = React.useState(false);
  const [downloadJobs, setDownloadJobs] = React.useState<DownloadJob[]>([]);
  const [downloadJobsLoading, setDownloadJobsLoading] = React.useState(false);
  const [metricsOpen, setMetricsOpen] = React.useState(false);
  const [artifactCenterOpen, setArtifactCenterOpen] = React.useState(false);
  const [adapterReport, setAdapterReport] = React.useState<AdapterSelfCheckReport | null>(null);
  const [adapterChecking, setAdapterChecking] = React.useState(false);
  const [batchManagerOpen, setBatchManagerOpen] = React.useState(false);
  const [logsOpen, setLogsOpen] = React.useState(false);
  const [projectOverviewOpen, setProjectOverviewOpen] = React.useState(false);

  React.useEffect(() => {
    const handleResult = (event: Event) => {
      const detail = (event as CustomEvent<{ report?: AdapterSelfCheckReport; error?: string }>).detail;
      setAdapterChecking(false);
      if (detail.error) message.error(`兼容性自检失败：${detail.error}`);
      else if (detail.report) setAdapterReport(detail.report);
    };
    window.addEventListener('adapter-self-check-result', handleResult);
    return () => window.removeEventListener('adapter-self-check-result', handleResult);
  }, []);

  const loadDownloadJobs = React.useCallback(async () => {
    setDownloadJobsLoading(true);
    try {
      setDownloadJobs(await window.electronAPI.tasks.listDownloads());
    } finally {
      setDownloadJobsLoading(false);
    }
  }, []);

  // 监听任务控制台打开批次选择器
  React.useEffect(() => {
    const handleOpenBatchManager = () => setBatchManagerOpen(true);
    window.addEventListener('open-batch-manager', handleOpenBatchManager);
    return () => window.removeEventListener('open-batch-manager', handleOpenBatchManager);
  }, []);

  // 只接受带真实范围摘要的批次预览事件；旧的无归属裸数组事件一律 fail-closed。
  React.useEffect(() => {
    const handleBatchDownloadOutputs = (e: Event) => {
      const detail = (e as CustomEvent<{ outputs?: OutputItem[]; scopeSummary?: OutputScopeSummary } | OutputItem[]>).detail;
      if (Array.isArray(detail)) {
        // 旧集成格式没有项目/批次归属：拒绝打开预览，避免生成无归属下载范围。
        if (detail.length > 0) message.error('下载事件缺少项目或批次归属，已拒绝打开预览');
        return;
      }
      const outputs = detail?.outputs;
      const scope = detail?.scopeSummary;
      const hasScope = !!scope
        && typeof scope.projectName === 'string' && scope.projectName.trim().length > 0
        && typeof scope.batchId === 'string' && scope.batchId.trim().length > 0;
      if (!outputs || outputs.length === 0) return;
      if (!hasScope) {
        message.error('下载范围缺少项目或批次归属，已拒绝打开预览');
        return;
      }
      setCompletedOutputs(outputs);
      setPreviewScope(scope);
      setPreviewOpen(true);
    };
    window.addEventListener('batch-download-outputs', handleBatchDownloadOutputs);
    return () => window.removeEventListener('batch-download-outputs', handleBatchDownloadOutputs);
  }, []);

  // 运行中的任务数（包含 executing + generating）
  const runningCount = tasks.filter(
    (t) => t.status === 'executing' || t.status === 'generating'
  ).length;
  // 排队中的任务数
  const queuedCount = tasks.filter((t) => t.status === 'queued').length;
  // 当前项目内已完成且有产物的任务数
  const completedWithOutputs = tasks.filter(
    (t) => (t.projectId || 'default-project') === activeProjectId && t.status === 'done' && t.outputs.length > 0
  ).length;
  const successRate = calculatePlatformSuccessRate(tasks);
  const platformStats = getPlatformTaskStats(tasks);
  const completedDurations = tasks
    .filter((task) => task.status === 'done' && task.runtime?.startedAt)
    .map((task) => new Date(task.updatedAt).getTime() - new Date(task.runtime!.startedAt).getTime())
    .filter((duration) => duration >= 0);
  const averageMinutes = completedDurations.length
    ? Math.round(completedDurations.reduce((sum, duration) => sum + duration, 0) / completedDurations.length / 60_000)
    : 0;

  // 处理暂停/继续
  const handleTogglePause = async () => {
    if (!schedulerPaused) {
      const paused = await batchPause();
      if (paused) message.info('任务调度已暂停');
    } else {
      const resumed = await resumeAll();
      if (resumed) {
        message.success('任务调度已恢复');
      } else {
        message.warning(useTaskStore.getState().error || '部分任务未能恢复，请查看任务详情');
      }
    }
  };

  // 批量下载统一先选择当前项目的具体批次，禁止默认全历史。
  const handleBatchDownload = () => {
    if (completedWithOutputs === 0) {
      message.info('当前项目暂无已完成产物');
      return;
    }
    setBatchManagerOpen(true);
  };

  const handleDownloadBatch = (outputs: OutputItem[], scope: OutputScopeSummary) => {
    setCompletedOutputs(outputs);
    setPreviewScope(scope);
    setPreviewOpen(true);
  };

  // 执行下载
  const handleDoDownload = async (selectedOutputs: OutputItem[]) => {
    // 获取下载目录设置
    const settings = await window.electronAPI.settings.get();
    const saveDir = settings.downloadDir || undefined;

    const result = await window.electronAPI.tasks.downloadOutputs(selectedOutputs, saveDir);
    await loadDownloadJobs();
    if (result.success) {
      if (result.failed > 0) {
        message.warning(`已下载 ${result.count} 个，失败 ${result.failed} 个：${result.error || '地址不可用'}`);
      } else {
        message.success(`已下载 ${result.count} 个产物到 ${result.saveDir || '下载目录'}`);
        setPreviewOpen(false);
      }
    } else {
      message.error(`下载失败：${result.error || '未能获取文件'}`);
    }
  };

  const handleRetryDownload = async (job: DownloadJob) => {
    const result = await window.electronAPI.tasks.downloadOutputs([{
      taskId: job.taskId,
      prompt: '',
      outputs: [job.url],
      accountId: job.accountId,
      mode: job.mode,
    }], job.saveDir);
    await loadDownloadJobs();
    if (result.success) message.success('重新下载成功');
    else message.error(`重新下载失败：${result.error || '地址不可用'}`);
  };

  // 更多操作菜单
  const moreMenuItems: MenuProps['items'] = [
    {
      key: 'project-overview',
      label: '项目概览',
      onClick: () => setProjectOverviewOpen(true),
    },
    {
      key: 'batches',
      label: '任务批次',
      onClick: () => setBatchManagerOpen(true),
    },
    {
      key: 'logs',
      label: '运行日志',
      onClick: () => setLogsOpen(true),
    },
    {
      key: 'integrity',
      label: '检查数据完整性',
      onClick: async () => {
        const result = await window.electronAPI.system.checkIntegrity();
        if (result.success) message.success('数据完整性检查通过');
        else message.error(result.issues.join('；'));
      },
    },
    {
      key: 'backup',
      label: '导出完整备份',
      onClick: async () => {
        const result = await window.electronAPI.system.exportBackup();
        if (result.success) message.success(`备份已导出：${result.filePath}`);
        else if (result.error) message.error(result.error);
      },
    },
    {
      key: 'restore',
      label: '恢复完整备份',
      onClick: async () => {
        const result = await window.electronAPI.system.restoreBackup();
        if (result.success) message.success('备份已恢复，请重新启动应用');
        else if (result.error) message.error(result.error);
      },
    },
    {
      key: 'updates',
      label: '检查应用更新',
      onClick: async () => {
        const result = await window.electronAPI.system.checkUpdate();
        if (!result.success) message.error(result.error);
        else if (result.hasUpdate) Modal.info({ title: `发现新版本 ${result.latestVersion}`, content: result.name, okText: '打开发布页面', onOk: () => result.url && window.open(result.url, '_blank') });
        else message.success(`当前已是最新版本 ${result.currentVersion}`);
      },
    },
    {
      key: 'adapter-check',
      label: adapterChecking ? '兼容性自检中...' : '豆包页面兼容性自检',
      disabled: adapterChecking,
      onClick: () => {
        setAdapterChecking(true);
        window.dispatchEvent(new CustomEvent('adapter-self-check'));
      },
    },
    {
      key: 'adapter-import',
      label: '导入页面适配规则',
      onClick: async () => {
        const selected = await window.electronAPI.tasks.selectAdapterRules();
        if (!selected.success || !selected.bundle) {
          if (selected.error) message.error(selected.error);
          return;
        }
        const result = await installAdapterBundle(selected.bundle);
        if (result.ok) message.success(`适配规则 ${selected.bundle.version} 已安装`);
        else message.error(result.error);
      },
    },
    {
      key: 'adapter-rollback',
      label: '回退页面适配规则',
      onClick: async () => {
        const result = await rollbackAdapterBundle();
        if (result.ok) message.success(`已回退到适配规则 ${result.version}`);
        else message.warning(result.error);
      },
    },
    {
      key: 'metrics',
      label: '运行统计',
      onClick: () => setMetricsOpen(true),
    },
    {
      key: 'diagnostics',
      label: '导出诊断包',
      onClick: async () => {
        const result = await window.electronAPI.tasks.exportDiagnostics();
        if (result.success) message.success(`诊断包已导出：${result.filePath}`);
        else if (result.error) message.error(`导出失败：${result.error}`);
      },
    },
    {
      key: 'settings',
      label: '偏好设置',
      onClick: () => setSettingsOpen(true),
    },
    {
      key: 'about',
      label: '关于豆包工作室',
    },
  ];

  return (
    <>
    <div
      className="flex items-center justify-between h-11 px-3 bg-db-bg-secondary border-b border-db-border"
      style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}
    >
      {/* 左侧：标题 + 面板切换 */}
      <div className="flex items-center gap-3" style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}>
        {/* 侧边栏折叠按钮 */}
        <Tooltip title={sidebarCollapsed ? '展开面板' : '折叠面板'}>
          <button className="btn-ghost" onClick={onToggleSidebar}>
            {sidebarCollapsed ? <MenuUnfoldOutlined /> : <MenuFoldOutlined />}
          </button>
        </Tooltip>

        {/* 应用标题 */}
        <div className="flex items-center gap-2">
          <span className="text-lg font-bold text-db-accent tracking-tight">
            豆包工作室
          </span>
            <span className="text-2xs text-db-text-muted bg-db-surface px-1.5 py-0.5 rounded whitespace-nowrap"
              title={FREE_FAST_ONLY ? '豆包视频仅使用 Seedance 2.0 Fast，按本地每日 6 点估算，出现付费或升级提示时暂停。Dola 使用独立额度规则。' : undefined}>
              {FREE_FAST_ONLY ? '豆包 Fast · 额度估算' : 'v2.0'}
          </span>
        </div>
        <ProjectSwitcher />

        {/* 任务状态指示 */}
        <div className="flex items-center gap-3 ml-4 text-xs text-db-text-secondary">
          {runningCount > 0 && (
            <span className="flex items-center gap-1">
              <span className="status-dot busy" />
              执行中 {runningCount}
            </span>
          )}
          {queuedCount > 0 && (
            <span className="flex items-center gap-1">
              <span className="w-2 h-2 rounded-full bg-blue-400" />
              排队 {queuedCount}
            </span>
          )}
        </div>
      </div>

      {/* 中间：可拖拽区域 */}
      <div className="flex-1" />

      {/* 右侧：全局操作 + 窗口控制 */}
      <div className="flex items-center gap-1" style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}>
        {/* 暂停/继续 */}
        <Tooltip title={schedulerPaused ? '继续所有任务' : '暂停所有任务'}>
          <button className="btn-ghost" onClick={handleTogglePause}>
            {schedulerPaused ? <PlayCircleOutlined /> : <PauseCircleOutlined />}
          </button>
        </Tooltip>

        {/* 批量下载 */}
        <Tooltip title="产物中心">
          <button className="btn-ghost" onClick={() => setArtifactCenterOpen(true)}>
            <AppstoreOutlined />
          </button>
        </Tooltip>

        {/* 批量下载：先选择当前项目的具体批次，禁止默认全历史 */}
        <Tooltip title={completedWithOutputs > 0 ? `按批次下载：当前项目有 ${completedWithOutputs} 个含产物任务，选择批次后确认实际范围` : '当前项目暂无已完成产物'}>
          <button
            className={`btn-ghost flex items-center gap-1 ${completedWithOutputs === 0 ? 'opacity-40 cursor-not-allowed' : ''}`}
            onClick={handleBatchDownload}
            disabled={completedWithOutputs === 0}
          >
            <DownloadOutlined />
            <span className="text-2xs">批量下载 · 已完成 {completedWithOutputs}</span>
          </button>
        </Tooltip>

        <Tooltip title="下载记录">
          <button
            className="btn-ghost"
            onClick={() => {
              setDownloadQueueOpen(true);
              void loadDownloadJobs();
            }}
          >
            <HistoryOutlined />
          </button>
        </Tooltip>

        <Dropdown menu={{ items: moreMenuItems }} trigger={['click']}>
          <button className="btn-ghost" title="更多">
            <MoreOutlined />
          </button>
        </Dropdown>

        {/* 分隔线 */}
        <div className="w-px h-5 bg-db-border mx-1" />

        {/* 窗口控制按钮 */}
        <Tooltip title="最小化">
          <button className="btn-ghost" onClick={() => window.electronAPI?.system?.minimize()}>
            <MinusOutlined style={{ fontSize: 12 }} />
          </button>
        </Tooltip>
        <Tooltip title="最大化">
          <button className="btn-ghost" onClick={() => window.electronAPI?.system?.toggleMaximize()}>
            <BorderOutlined style={{ fontSize: 11 }} />
          </button>
        </Tooltip>
        <Tooltip title="关闭">
          <button
            className="btn-ghost hover:!bg-red-500/20 hover:!text-red-400"
            onClick={() => window.electronAPI?.system?.close()}
          >
            <CloseOutlined style={{ fontSize: 12 }} />
          </button>
        </Tooltip>
      </div>
    </div>

    {/* 设置 Modal */}
    <SettingsModal open={settingsOpen} onClose={() => setSettingsOpen(false)} />

    {/* 产物预览 Modal */}
    <OutputPreviewModal
      open={previewOpen}
      outputs={completedOutputs}
      scopeSummary={previewScope}
      onClose={() => setPreviewOpen(false)}
      onDownload={handleDoDownload}
    />
    <DownloadQueueModal
      open={downloadQueueOpen}
      jobs={downloadJobs}
      loading={downloadJobsLoading}
      onClose={() => setDownloadQueueOpen(false)}
      onRefresh={() => void loadDownloadJobs()}
      onRetry={handleRetryDownload}
    />
    <ArtifactCenterModal open={artifactCenterOpen} onClose={() => setArtifactCenterOpen(false)} />
    <BatchManagerModal open={batchManagerOpen} onClose={() => setBatchManagerOpen(false)} onDownloadBatch={handleDownloadBatch} />
    <LogCenterModal open={logsOpen} onClose={() => setLogsOpen(false)} />
    <ProjectOverviewModal open={projectOverviewOpen} onClose={() => setProjectOverviewOpen(false)} />
    <Modal title="运行统计" open={metricsOpen} onCancel={() => setMetricsOpen(false)} footer={null} width={560}>
      <Progress percent={successRate} status={successRate >= 80 ? 'success' : 'normal'} />
      <div style={{ marginTop: 8, fontSize: 12, color: '#888' }}>
        平台成功率只统计平台生成结果；依赖阻断（dependency_failed / dependency_missing / dependency_cycle）不计入分子或分母。
      </div>
      <Descriptions column={2} size="small" style={{ marginTop: 18 }}>
        <Descriptions.Item label="任务总数">{tasks.length}</Descriptions.Item>
        <Descriptions.Item label="成功率">{successRate}%</Descriptions.Item>
        <Descriptions.Item label="平均完成时间">{averageMinutes} 分钟</Descriptions.Item>
        <Descriptions.Item label="等待人工处理">
          {tasks.filter((task) => task.status === 'waiting_verification' || task.status === 'waiting_generation_confirmation' || task.status === 'manual_submission_observing' || task.status === 'paused').length}
        </Descriptions.Item>
        <Descriptions.Item label="失败任务">{platformStats.platformFailed}</Descriptions.Item>
        <Descriptions.Item label="依赖阻断">{platformStats.dependencyBlocked}</Descriptions.Item>
        <Descriptions.Item label="下载失败">{downloadJobs.filter((job) => job.status === 'failed').length}</Descriptions.Item>
        <Descriptions.Item label="可用账号">
          {accounts.filter((account) => !account.seedanceQuota?.exhausted && !account.health?.verificationRequired && account.health?.loginState !== 'expired').length}
        </Descriptions.Item>
        <Descriptions.Item label="额度耗尽账号">{accounts.filter((account) => account.seedanceQuota?.exhausted).length}</Descriptions.Item>
      </Descriptions>
    </Modal>
    <Modal
      title={`豆包页面兼容性 · ${adapterReport?.score ?? 0} 分`}
      open={!!adapterReport}
      onCancel={() => setAdapterReport(null)}
      footer={null}
      width={680}
    >
      {adapterReport && (
        <>
          <Progress percent={adapterReport.score} status={adapterReport.score >= 80 ? 'success' : 'exception'} />
          <Descriptions column={1} size="small" style={{ marginTop: 16 }}>
            <Descriptions.Item label="适配器版本">{adapterReport.adapterVersion}</Descriptions.Item>
            <Descriptions.Item label="页面地址">{adapterReport.pageUrl}</Descriptions.Item>
            {adapterReport.items.map((item) => (
              <Descriptions.Item key={item.key} label={item.label}>
                <span style={{ color: item.ok ? '#34d399' : '#fb7185' }}>{item.ok ? '正常' : '异常'}</span>
                <span style={{ marginLeft: 8, color: '#888' }}>{item.detail}</span>
              </Descriptions.Item>
            ))}
          </Descriptions>
        </>
      )}
    </Modal>
    </>
  );
};
