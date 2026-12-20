/**
 * 分镜列表插件
 * 原 SceneList 组件的插件化包装
 */

import React from 'react';
import SceneList from '../../SceneList';
import { useStoryboardContext } from '../../core/StoryboardContext';
import { toErrorMessage } from '../../../../utils/errorMessage';

const SceneListPlugin: React.FC = () => {
  const {
    scenes,
    selectedScene,
    setSelectedScene,
    isLoading,
    sceneActions,
    generationActions,
    state,
    tasks,
    handleEpisodeSelect,
    handleStandaloneEpisodeChange,
    handleCreateNextEpisode,
    showToast,
  } = useStoryboardContext();

  return (
    <SceneList
      scenes={scenes}
      selectedScene={selectedScene}
      projectId={state.currentProjectId}
      scriptId={state.currentScriptId}
      scripts={state.scripts}
      currentEpisode={state.currentEpisode}
      currentScriptId={state.currentScriptId}
      standaloneMaxEpisode={state.standaloneMaxEpisode}
      onSelectScene={setSelectedScene}
      onInsertScene={sceneActions.insertScene}
      onDeleteScene={sceneActions.deleteScene}
      onMoveScene={sceneActions.moveScene}
      onUpdateDescription={sceneActions.updateDescription}
      onReorderScenes={sceneActions.reorderScenes}
      onGenerateImage={generationActions.generateImage}
      onGenerateVideo={generationActions.generateVideo}
      onUpdateScene={async (id, updates) => {
        await sceneActions.updateScene(id, updates);
      }}
      tasks={tasks}
      onBatchGenerate={(overwrite) => generationActions.handleBatchFrameGeneration(overwrite)}
      isBatchGenerating={state.isBatchFrameSubmitting}
      batchProgress={0}
      onBatchGenerateVideo={(overwrite) => generationActions.handleBatchVideoGeneration(overwrite)}
      isBatchGeneratingVideo={state.isBatchVideoSubmitting}
      batchVideoProgress={0}
      isLoading={isLoading}
      onPlayAnimatic={() => {
        const event = new CustomEvent('openAnimaticTab', {
          detail: { scriptId: state.currentScriptId }
        });
        window.dispatchEvent(event);
      }}
      onEpisodeSelect={handleEpisodeSelect}
      onStandaloneEpisodeChange={handleStandaloneEpisodeChange}
      onCreateNextEpisode={handleCreateNextEpisode}
      onUpdateEpisodeTitle={async (scriptId, title) => {
        try {
          const { updateScriptTitle } = await import('../../../../services/scripts');
          await updateScriptTitle(scriptId, title);
          // 只传 projectId：核心层会重拉列表并保留当前选中；带 scriptId 会把选中切到被改名的那集
          window.dispatchEvent(new CustomEvent('reload-scripts', {
            detail: { projectId: state.currentProjectId },
          }));
        } catch (err: any) {
          console.error('更新标题失败:', err);
          showToast(toErrorMessage(err) || '更新标题失败', 'error');
        }
      }}
    />
  );
};

export default SceneListPlugin;
