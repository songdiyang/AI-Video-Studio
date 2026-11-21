import React, { useMemo, useState } from 'react';
import { Character } from './types';
import CharacterCard from './CharacterCard';
import SimpleCharacterCard from './SimpleCharacterCard';

/** 标签兼容逗号串与 JSON 数组两种历史存法 */
function parseTags(value?: string): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed)) return parsed.map((tag) => String(tag).trim()).filter(Boolean);
  } catch { /* 逗号串 */ }
  return value.split(/[,，]/).map((tag) => tag.trim()).filter(Boolean);
}

interface CharactersTabProps {
  characters: string[];
  dbCharacters: Character[];
  isLoadingCharacters: boolean;
  scenes?: any[];
  activeCharacterIds?: string[];
  /** 分镜状态覆写映射：characterId -> 状态信息 */
  storyboardStates?: Record<number, { stateId: number; stateName: string; stateImage?: string; stateOutfit?: string }>;
  onGenerateViews: (charName: string, characterId: number) => void;
  onShowDetail: (character: Character) => void;
  onPreview?: (character: Character) => void;
  onDelete?: (character: Character) => void;
  onStoryboardStateChange?: (characterId: number, state: { stateId: number; stateName: string; stateImage?: string; stateOutfit?: string } | null) => void;
}

const CharactersTab: React.FC<CharactersTabProps> = ({
  characters,
  dbCharacters,
  isLoadingCharacters,
  scenes,
  activeCharacterIds = [],
  storyboardStates = {},
  onGenerateViews,
  onShowDetail,
  onPreview,
  onDelete,
  onStoryboardStateChange,
}) => {
  // 角色级标签筛选：不同角色类型（主角/反派/动物…）可直接过滤
  const [tagFilter, setTagFilter] = useState<string | null>(null);
  const allTags = useMemo(() => {
    const set = new Set<string>();
    for (const character of dbCharacters) for (const tag of parseTags(character.tags)) set.add(tag);
    return [...set].sort((a, b) => a.localeCompare(b, 'zh'));
  }, [dbCharacters]);
  const effectiveFilter = tagFilter && allTags.includes(tagFilter) ? tagFilter : null;
  const visibleCharacters = effectiveFilter
    ? dbCharacters.filter((character) => parseTags(character.tags).includes(effectiveFilter))
    : dbCharacters;

  return (
    <div className="space-y-1">
      {allTags.length > 0 && (
        <div className="flex flex-wrap items-center gap-1 pb-1">
          <span className="shrink-0 text-[10px] text-(--text-muted)">标签</span>
          <button
            type="button"
            onClick={() => setTagFilter(null)}
            className={`rounded-full border px-2 py-0.5 text-[10px] transition-colors ${!effectiveFilter
              ? 'border-(--accent)/50 bg-(--accent)/10 text-(--accent)'
              : 'border-(--border-color) text-(--text-secondary) hover:bg-(--bg-card-hover)'}`}
          >
            全部
          </button>
          {allTags.map((tag) => (
            <button
              key={tag}
              type="button"
              onClick={() => setTagFilter(effectiveFilter === tag ? null : tag)}
              className={`rounded-full border px-2 py-0.5 text-[10px] transition-colors ${effectiveFilter === tag
                ? 'border-(--accent)/50 bg-(--accent)/10 text-(--accent)'
                : 'border-(--border-color) text-(--text-secondary) hover:bg-(--bg-card-hover)'}`}
            >
              {tag}
            </button>
          ))}
        </div>
      )}
      {isLoadingCharacters ? (
        <div className="text-center py-12">
          <div className="inline-block animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600 mb-2"></div>
          <p className="text-sm text-(--text-secondary)">加载中...</p>
        </div>
      ) : visibleCharacters.length > 0 ? (
        visibleCharacters.map((char) => (
          <CharacterCard
            key={char.id}
            character={char}
            scenes={scenes}
            isGenerating={activeCharacterIds.includes(String(char.id))}
            storyboardState={storyboardStates[char.id] || null}
            onGenerateViews={onGenerateViews}
            onShowDetail={onShowDetail}

            onDelete={onDelete}
            onStoryboardStateChange={onStoryboardStateChange}
          />
        ))
      ) : dbCharacters.length > 0 ? (
        <div className="py-8 text-center text-xs text-(--text-muted)">
          当前标签下暂无角色
        </div>
      ) : characters.length > 0 ? (
        <>
          {characters.map((char, idx) => (
            <SimpleCharacterCard
              key={idx}
              name={char}
              scenes={scenes}
              isGenerating={false}
              onGenerateViews={(charName) => onGenerateViews(charName, 0)}
              onPreview={(resource) => onPreview?.({ id: 0, name: resource.name } as Character)}
            />
          ))}
        </>
      ) : (
        <div className="text-center py-10 text-(--text-secondary)">
          <p className="text-sm">暂无角色</p>
          <p className="text-xs mt-1 text-(--text-muted)">生成分镜后自动识别，或点击「新建角色」手动添加</p>
        </div>
      )}
    </div>
  );

};

export default CharactersTab;
