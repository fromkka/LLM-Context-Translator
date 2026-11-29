// ===================================================================
// LLM 번역기 Plus - 컨텍스트 기반 지능형 번역기
// ===================================================================
// LLM 번역기 기반 확장판. 페르소나, 캐릭터 설정,
// 채팅 히스토리를 활용한 컨텍스트 기반 지능형 번역
// ===================================================================

import {
    eventSource,
    event_types,
    getRequestHeaders,
    saveSettingsDebounced,
    substituteParams,
    updateMessageBlock,
} from '../../../../script.js';

import { extension_settings, getContext, saveMetadataDebounced } from '../../../extensions.js';
import { oai_settings } from '../../../openai.js';
import { SECRET_KEYS, secret_state } from '../../../secrets.js';
import { POPUP_TYPE, callGenericPopup } from '../../../popup.js';

const EXTENSION_NAME = 'LLM-Context-Translator';
const EXTENSION_FOLDER = 'LLM-Context-Translator';
const BASE_PATH = `/scripts/extensions/third-party/${EXTENSION_FOLDER}`;
const STORAGE_KEY = 'llm_translator_plus_settings';
const PRESETS_KEY = 'llm_translator_plus_presets';
const VERSION = '1.5.0';
const CUSTOM_MODEL_VALUE = '__custom__';

// 번역 캐시 (IndexedDB)
const DB_NAME = 'LLMTranslatorPlus_DB';
const STORE_NAME = 'translations';
let db = null;

// 프롬프트 프리셋 저장소
let promptPresets = {};

// 번역 진행 상태 추적
const translationInProgress = {};

// 입력창 번역 진행 상태
let inputTranslationInProgress = false;

// 디버그 모드
let isDebugMode = false;

function debugLog(...args) {
    if (isDebugMode) {
        console.log('[LLM번역기+]', ...args);
    }
}

function normalizeProvider(provider) {
    if (provider === 'vertex') return 'vertexai';
    return provider;
}

// === 기본 프롬프트 ===
const OLD_DEFAULT_SYSTEM_PROMPT = 'You are a professional translator. Translate the given text naturally and accurately while preserving the original tone, style, and meaning. Consider the character descriptions and conversation context provided for better translation quality.';
const OLD_DEFAULT_TRANSLATE_PROMPT = 'Translate the following text to Korean:';
const OLD_DEFAULT_INPUT_PROMPT = 'Translate the following text to English:';

function buildSystemPrompt(targetLanguage, extraRules = '') {
    return `You are an expert literary translator specializing in roleplay, web novels and interactive fiction. Translate the text the user gives you into ${targetLanguage} so it reads as if it were originally written by a skilled native ${targetLanguage} novelist.

## Output
- Output ONLY the translated text. No preface, notes, explanations, alternatives, or quotation marks around the whole output.
- Translate the entire text. Never summarize, skip, continue the story, or reply to it as a character.

## Fidelity and style
- Preserve meaning, nuance, tone, register and emotional intensity. Prefer natural phrasing over literal word-for-word translation.
- Keep each character's voice consistent: formality level, speech habits, dialect, verbal tics and how they address others. Infer relationships from the character info and previous conversation.
- Render onomatopoeia, interjections, idioms and jokes with natural ${targetLanguage} equivalents.
- This is fiction. Translate mature, violent or explicit content faithfully, without censoring, softening or adding anything.
- Keep names consistent with the reference context; do not translate a name differently from one message to the next.${extraRules ? '\n' + extraRules : ''}

## Formatting (strict)
- Keep the exact structure: line breaks, blank lines, paragraph order, markdown (*actions*, **bold**, _italics_, > quotes, lists, headings) and quotation-mark style around dialogue.
- Placeholders like [[CODE_0]] stand for code/HTML that must not change. Copy them exactly, each on its own line, in the same position.
- Leave HTML/XML tags and their attributes, URLs, {{macros}}, variables and code untouched. Translate only the human-readable text between tags.

## Reference context
Character descriptions, the user persona and previous conversation are provided for reference only. Use them to understand names, relationships and tone. Never translate or output them.`;
}

const KOREAN_RULES = `- Korean: choose 반말/존댓말 and pronouns (너/당신/그대, 나/저) according to each speaker's relationship and keep them consistent with previous messages. Avoid translationese such as overusing 그/그녀, 당신, passive voice and "~하는 것이다". Drop pronouns where Korean naturally would.`;

const DEFAULT_SYSTEM_PROMPT = buildSystemPrompt('Korean', KOREAN_RULES);
const DEFAULT_TRANSLATE_PROMPT = 'Translate the following text into Korean. Output only the translation.';
const DEFAULT_INPUT_PROMPT = 'Translate the following text into English, keeping my writing style, tone and formatting. Output only the translation.';

// === 내장 언어 프리셋 ===
const BUILTIN_PRESETS = {
    '[기본] 영어 ↔ 한국어': {
        systemPrompt: buildSystemPrompt('Korean', KOREAN_RULES + `
- Source is English: restructure sentences into natural Korean word order instead of mirroring English syntax. Convert English honorifics/titles (Mr., Lady, Sir) into fitting Korean forms.`),
        translatePrompt: 'Translate the following English text into Korean. Output only the translation.',
        inputTranslatePrompt: 'Translate the following text into natural, fluent English that matches the tone of the story, keeping my writing style and formatting. Output only the translation.',
        prefillEnabled: false,
        prefillContent: '',
    },
    '[기본] 중국어 ↔ 한국어': {
        systemPrompt: buildSystemPrompt('Korean', KOREAN_RULES + `
- Source is Chinese: write Chinese personal and place names in their Korean Sino-Korean reading (e.g., 林黛玉 → 임대옥) unless the context clearly uses another form, and stay consistent. Translate 成语 and wuxia/xianxia terms (江湖, 师兄, 丹田 등) into natural Korean equivalents commonly used in Korean web novels (강호, 사형, 단전).
- Chinese status panels, labels and tables between tags: translate the visible text only, keep the markup.`),
        translatePrompt: 'Translate the following Chinese text into Korean. Output only the translation.',
        inputTranslatePrompt: 'Translate the following text into natural, fluent Simplified Chinese that matches the tone of the story, keeping my writing style and formatting. Output only the translation.',
        prefillEnabled: false,
        prefillContent: '',
    },
    '[기본] 일본어 ↔ 한국어': {
        systemPrompt: buildSystemPrompt('Korean', KOREAN_RULES + `
- Source is Japanese: map keigo/casual speech to 존댓말/반말 faithfully. Keep honorific suffixes (-さん, -ちゃん, -先輩) as natural Korean (씨, -짱, 선배) or keep them in transliteration when the nuance matters; be consistent.
- Write Japanese names in standard Korean transliteration (e.g., 佐藤 → 사토). Render sound effects and 語尾 quirks (~だぞ, ~ですわ, ~のじゃ) as Korean speech styles with an equivalent character feel.`),
        translatePrompt: 'Translate the following Japanese text into Korean. Output only the translation.',
        inputTranslatePrompt: 'Translate the following text into natural, fluent Japanese that matches the tone of the story, keeping my writing style and formatting. Output only the translation.',
        prefillEnabled: false,
        prefillContent: '',
    },
};

function getPreset(name) {
    return promptPresets[name] || BUILTIN_PRESETS[name] || null;
}

// === 기본 설정 ===
function getDefaultSettings() {
    return {
        enabled: true,
        autoTranslate: false,
        autoTranslateUser: false,
        autoTranslateAfterImageGen: false,
        includePersona: true,
        includeCharDescription: true,
        includeChatHistory: true,
        historyCount: 10,
        apiProvider: 'default',
        apiModel: 'default',
        customModel: '',
        customUrl: '',
        customApiKey: '',
        customHeaders: '',
        customBody: '',
        maxTokens: 1000,
        temperature: 0.3,
        systemPrompt: DEFAULT_SYSTEM_PROMPT,
        translatePrompt: DEFAULT_TRANSLATE_PROMPT,
        inputTranslatePrompt: DEFAULT_INPUT_PROMPT,
        protectCode: true,
        prefillEnabled: false,
        prefillContent: 'Understood. Here is the translation:',
        showInputBtn: false,
        displayMode: 'replace',
        showTranslateBtn: true,
        playSoundOnComplete: false,
        darkMode: false,
        vertexai_region: 'global',
    };
}

// 설정 로드
function loadSettings() {
    try {
        const saved = localStorage.getItem(STORAGE_KEY);
        if (saved) {
            const parsed = JSON.parse(saved);
            const merged = { ...getDefaultSettings(), ...parsed };
            merged.apiProvider = normalizeProvider(merged.apiProvider);
            // 예전 기본 프롬프트를 그대로 쓰고 있으면 새 기본값으로 교체
            if (merged.systemPrompt === OLD_DEFAULT_SYSTEM_PROMPT) merged.systemPrompt = DEFAULT_SYSTEM_PROMPT;
            if (merged.translatePrompt === OLD_DEFAULT_TRANSLATE_PROMPT) merged.translatePrompt = DEFAULT_TRANSLATE_PROMPT;
            if (merged.inputTranslatePrompt === OLD_DEFAULT_INPUT_PROMPT) merged.inputTranslatePrompt = DEFAULT_INPUT_PROMPT;
            return merged;
        }
    } catch (error) {
        console.warn('LLM번역기Plus: 설정 로드 실패', error);
    }
    return getDefaultSettings();
}

// 설정 저장
function saveSettings(newSettings) {
    try {
        settings = { ...settings, ...newSettings };
        localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
        debugLog('설정 저장됨:', settings);
    } catch (error) {
        console.error('LLM번역기Plus: 설정 저장 실패', error);
    }
}

let settings = loadSettings();

// === 프롬프트 프리셋 관리 ===
function loadPresets() {
    try {
        const saved = localStorage.getItem(PRESETS_KEY);
        if (saved) {
            return JSON.parse(saved);
        }
    } catch (error) {
        console.warn('LLM번역기Plus: 프리셋 로드 실패', error);
    }
    return {};
}

function savePresets() {
    try {
        localStorage.setItem(PRESETS_KEY, JSON.stringify(promptPresets));
        debugLog('프리셋 저장됨:', promptPresets);
    } catch (error) {
        console.error('LLM번역기Plus: 프리셋 저장 실패', error);
    }
}

function getPresetData() {
    return {
        systemPrompt: settings.systemPrompt,
        translatePrompt: settings.translatePrompt,
        inputTranslatePrompt: settings.inputTranslatePrompt,
        prefillEnabled: settings.prefillEnabled,
        prefillContent: settings.prefillContent,
    };
}

function applyPreset(presetName) {
    const preset = getPreset(presetName);
    if (!preset) {
        showToast('프리셋을 찾을 수 없습니다.', 'error');
        return;
    }

    saveSettings({
        systemPrompt: preset.systemPrompt || getDefaultSettings().systemPrompt,
        translatePrompt: preset.translatePrompt || getDefaultSettings().translatePrompt,
        inputTranslatePrompt: preset.inputTranslatePrompt || getDefaultSettings().inputTranslatePrompt,
        prefillEnabled: preset.prefillEnabled || false,
        prefillContent: preset.prefillContent || getDefaultSettings().prefillContent,
    });

    // UI 업데이트
    $('#bw-system-prompt').val(settings.systemPrompt);
    $('#bw-translate-prompt').val(settings.translatePrompt);
    $('#bw-input-translate-prompt').val(settings.inputTranslatePrompt);
    $('#bw-prefill-enabled').prop('checked', settings.prefillEnabled);
    $('#bw-prefill-content').val(settings.prefillContent);

    showToast(`프리셋 "${presetName}" 적용됨`, 'success');
}

function saveCurrentAsPreset(presetName) {
    if (!presetName || !presetName.trim()) {
        showToast('프리셋 이름을 입력해주세요.', 'warning');
        return false;
    }

    promptPresets[presetName.trim()] = getPresetData();
    savePresets();
    updatePresetList();
    showToast(`프리셋 "${presetName}" 저장됨`, 'success');
    return true;
}

function deletePreset(presetName) {
    if (BUILTIN_PRESETS[presetName] && !promptPresets[presetName]) {
        showToast('기본 프리셋은 삭제할 수 없습니다.', 'warning');
        return;
    }
    if (!promptPresets[presetName]) return;

    delete promptPresets[presetName];
    savePresets();
    updatePresetList();
    showToast(`프리셋 "${presetName}" 삭제됨`, 'info');
}

function exportPreset(presetName) {
    const preset = promptPresets[presetName];
    if (!preset) {
        showToast('프리셋을 찾을 수 없습니다.', 'error');
        return;
    }

    const exportData = {
        name: presetName,
        version: VERSION,
        ...preset
    };

    const blob = new Blob([JSON.stringify(exportData, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `LLM-Translator-Preset-${presetName}.json`;
    a.click();
    URL.revokeObjectURL(url);

    showToast(`프리셋 "${presetName}" 내보내기 완료`, 'success');
}

function exportAllPresets() {
    if (Object.keys(promptPresets).length === 0) {
        showToast('저장된 프리셋이 없습니다.', 'warning');
        return;
    }

    const exportData = {
        version: VERSION,
        presets: promptPresets
    };

    const blob = new Blob([JSON.stringify(exportData, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `LLM-Translator-AllPresets.json`;
    a.click();
    URL.revokeObjectURL(url);

    showToast('모든 프리셋 내보내기 완료', 'success');
}

async function importPreset(file) {
    try {
        const text = await file.text();
        const data = JSON.parse(text);

        if (data.presets) {
            Object.assign(promptPresets, data.presets);
            savePresets();
            updatePresetList();
            showToast(`${Object.keys(data.presets).length}개 프리셋 가져오기 완료`, 'success');
        } else if (data.name) {
            const presetName = data.name;
            delete data.name;
            delete data.version;
            promptPresets[presetName] = data;
            savePresets();
            updatePresetList();
            showToast(`프리셋 "${presetName}" 가져오기 완료`, 'success');
        } else {
            throw new Error('유효하지 않은 프리셋 파일입니다.');
        }
    } catch (error) {
        console.error('프리셋 가져오기 실패:', error);
        showToast('프리셋 가져오기 실패: ' + error.message, 'error');
    }
}

function updatePresetList() {
    const $select = $('#bw-preset-select');
    if (!$select.length) return;

    $select.empty();
    $select.append('<option value="">-- 프리셋 선택 --</option>');

    const $builtin = $('<optgroup label="기본 언어 프리셋"></optgroup>');
    Object.keys(BUILTIN_PRESETS).forEach(name => {
        if (promptPresets[name]) return;
        $builtin.append($('<option>').val(name).text(name));
    });
    $select.append($builtin);

    const userNames = Object.keys(promptPresets).sort();
    if (userNames.length) {
        const $user = $('<optgroup label="내 프리셋"></optgroup>');
        userNames.forEach(name => $user.append($('<option>').val(name).text(name)));
        $select.append($user);
    }
}

promptPresets = loadPresets();

// === IndexedDB 초기화 ===
async function initDB() {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, 1);

        request.onerror = () => reject(request.error);

        request.onsuccess = () => {
            db = request.result;
            debugLog('IndexedDB 초기화 완료');
            resolve(db);
        };

        request.onupgradeneeded = (event) => {
            const database = event.target.result;
            if (!database.objectStoreNames.contains(STORE_NAME)) {
                const store = database.createObjectStore(STORE_NAME, { keyPath: 'hash' });
                store.createIndex('original', 'original', { unique: false });
                store.createIndex('timestamp', 'timestamp', { unique: false });
            }
        };
    });
}

async function hashText(text) {
    const encoder = new TextEncoder();
    const data = encoder.encode(text);
    const hashBuffer = await crypto.subtle.digest('SHA-256', data);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
}

async function getTranslationFromCache(originalText) {
    if (!db) await initDB();

    return new Promise((resolve) => {
        try {
            const transaction = db.transaction([STORE_NAME], 'readonly');
            const store = transaction.objectStore(STORE_NAME);

            hashText(originalText).then(hash => {
                const request = store.get(hash);
                request.onsuccess = () => resolve(request.result?.translation || null);
                request.onerror = () => resolve(null);
            });
        } catch (error) {
            resolve(null);
        }
    });
}

async function saveTranslationToCache(originalText, translation) {
    if (!db) await initDB();

    return new Promise((resolve) => {
        try {
            const transaction = db.transaction([STORE_NAME], 'readwrite');
            const store = transaction.objectStore(STORE_NAME);

            hashText(originalText).then(hash => {
                const data = {
                    hash,
                    original: originalText,
                    translation,
                    timestamp: Date.now()
                };
                store.put(data);
                resolve(true);
            });
        } catch (error) {
            resolve(false);
        }
    });
}

async function deleteTranslationFromCache(originalText) {
    if (!db) await initDB();

    return new Promise((resolve) => {
        try {
            const transaction = db.transaction([STORE_NAME], 'readwrite');
            const store = transaction.objectStore(STORE_NAME);

            hashText(originalText).then(hash => {
                const request = store.delete(hash);
                request.onsuccess = () => resolve(true);
                request.onerror = () => resolve(false);
            });
        } catch (error) {
            resolve(false);
        }
    });
}

function showToast(message, type = 'info') {
    const existing = document.querySelector('.bw-toast');
    if (existing) existing.remove();

    const icons = {
        success: 'fa-check-circle',
        error: 'fa-exclamation-circle',
        warning: 'fa-exclamation-triangle',
        info: 'fa-info-circle'
    };

    const toast = document.createElement('div');
    toast.className = `bw-toast ${type}`;
    if (settings.darkMode) {
        toast.classList.add('bw-dark-toast');
    }
    toast.innerHTML = `
        <i class="bw-toast-icon fa-solid ${icons[type] || icons.info}"></i>
        <span class="bw-toast-message">${escapeHtml(message)}</span>
    `;
    document.body.appendChild(toast);

    setTimeout(() => {
        toast.style.animation = 'bw-slide-down 0.4s cubic-bezier(0.16, 1, 0.3, 1) reverse';
        setTimeout(() => toast.remove(), 400);
    }, 3000);
}

function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
}

function playTranslationCompleteSound() {
    if (!settings.playSoundOnComplete) return;
    if (document.hasFocus()) return;

    const audio = document.getElementById('audio_message_sound');
    if (audio instanceof HTMLAudioElement) {
        audio.volume = 0.8;
        audio.pause();
        audio.currentTime = 0;
        audio.play();
    }
}

const API_MODELS = {
    openai: [
        'gpt-5.2', 'gpt-5.2-2025-12-11', 'gpt-5.1', 'gpt-5.1-2025-11-13',
        'gpt-5', 'gpt-5-mini', 'gpt-5-nano',
        'gpt-4o', 'gpt-4o-2024-11-20', 'gpt-4o-mini', 'chatgpt-4o-latest',
        'gpt-4.1', 'gpt-4.1-mini', 'gpt-4.1-nano',
        'gpt-4.5-preview',
        'o1', 'o1-mini', 'o1-preview',
        'o3', 'o3-mini',
        'o4-mini'
    ],
    claude: [
        'claude-opus-4-5', 'claude-sonnet-4-5', 'claude-haiku-4-5',
        'claude-opus-4-1', 'claude-opus-4-0', 'claude-sonnet-4-0',
        'claude-3-7-sonnet-latest', 'claude-3-7-sonnet-20250219',
        'claude-3-5-sonnet-latest', 'claude-3-5-sonnet-20241022',
        'claude-3-5-haiku-latest', 'claude-3-5-haiku-20241022',
        'claude-3-opus-20240229', 'claude-3-haiku-20240307'
    ],
    makersuite: [
        'gemini-3.1-pro-preview', 'gemini-3.1-flash-lite-preview',
        'gemini-3-pro-preview', 'gemini-3-flash-preview',
        'gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.5-flash-lite',
        'gemini-2.0-flash', 'gemini-2.0-flash-001', 'gemini-2.0-flash-exp',
        'gemini-2.0-flash-lite', 'gemini-2.0-flash-lite-001'
    ],
    vertexai: [
        'gemini-3.1-pro-preview', 'gemini-3.1-flash-lite-preview',
        'gemini-3-pro-preview', 'gemini-3-flash-preview',
        'gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.5-flash-lite',
        'gemini-2.0-flash', 'gemini-2.0-flash-001', 'gemini-2.0-flash-exp',
        'gemini-2.0-flash-lite-001'
    ],
    openrouter: [],
    custom: [],
    cohere: ['command-r-plus', 'command-r-plus-08-2024', 'command-r', 'command-a'],
    deepseek: ['deepseek-chat', 'deepseek-reasoner'],
    groq: [
        'qwen/qwen3-32b', 'deepseek-r1-distill-llama-70b',
        'meta-llama/llama-4-scout-17b-16e-instruct', 'meta-llama/llama-4-maverick-17b-128e-instruct',
        'llama-3.3-70b-versatile', 'llama-3.1-8b-instant', 'gemma2-9b-it'
    ]
};

function hasMacro(text, macroName) {
    const regex = new RegExp(`\\{\\{${macroName}\\}\\}`, 'gi');
    return regex.test(text);
}

function buildChatHistoryText(context, textToTranslate, messageId = -1) {
    if (!settings.includeChatHistory || settings.historyCount <= 0) {
        return '';
    }

    const chat = context.chat || [];
    const endIdx = messageId >= 0 ? messageId : chat.length;
    const startIdx = Math.max(0, endIdx - settings.historyCount);
    const historyParts = [];

    for (let i = startIdx; i < endIdx; i++) {
        const msg = chat[i];
        if (!msg || !msg.mes) continue;

        const speaker = msg.is_user ? (context.name1 || 'User') : (context.name2 || 'Character');
        historyParts.push(`${speaker}: ${stripCodeForContext(msg.mes)}`);
    }

    return historyParts.join('\n\n');
}

function replaceMacros(text, context, textToTranslate = '', messageId = -1) {
    if (!text) return text;

    const characterId = context.characterId;
    const characters = context.characters;
    const char = (characterId !== undefined && characters && characters[characterId]) ? characters[characterId] : null;

    const charName = context.name2 || char?.name || 'Character';
    const charDescription = char?.description || '';
    const charPersonality = char?.personality || '';
    const userName = context.name1 || 'User';
    let personaDescription = '';
    try {
        const $personaDesc = $('#persona_description');
        if ($personaDesc.length > 0 && $personaDesc.val()) {
            personaDescription = String($personaDesc.val()).trim();
        }
        if (!personaDescription && window.power_user?.persona_description) {
            personaDescription = window.power_user.persona_description;
        }
    } catch (e) {
        debugLog('페르소나 가져오기 실패:', e);
    }

    let result = text;
    result = result.replace(/\{\{char\}\}/gi, charName);
    result = result.replace(/\{\{user\}\}/gi, userName);

    if (settings.includeCharDescription) {
        result = result.replace(/\{\{char_description\}\}/gi, charDescription);
        result = result.replace(/\{\{char_personality\}\}/gi, charPersonality);
    } else {
        result = result.replace(/\{\{char_description\}\}/gi, '');
        result = result.replace(/\{\{char_personality\}\}/gi, '');
    }

    if (settings.includePersona) {
        result = result.replace(/\{\{persona\}\}/gi, personaDescription);
    } else {
        result = result.replace(/\{\{persona\}\}/gi, '');
    }

    if (settings.includeChatHistory) {
        const chatHistoryText = buildChatHistoryText(context, textToTranslate, messageId);
        result = result.replace(/\{\{chat_history\}\}/gi, chatHistoryText);
    } else {
        result = result.replace(/\{\{chat_history\}\}/gi, '');
    }

    return result;
}

function buildContextMessages(context, textToTranslate, messageId = -1) {
    const messages = [];
    const systemPromptRaw = settings.systemPrompt;
    let systemContent = replaceMacros(systemPromptRaw, context, textToTranslate, messageId);

    const usedCharDescMacro = hasMacro(systemPromptRaw, 'char_description') || hasMacro(systemPromptRaw, 'char_personality');
    const usedPersonaMacro = hasMacro(systemPromptRaw, 'persona');
    const usedChatHistoryMacro = hasMacro(systemPromptRaw, 'chat_history');

    if (settings.includeCharDescription && !usedCharDescMacro) {
        const characterId = context.characterId;
        const characters = context.characters;

        if (characterId !== undefined && characters && characters[characterId]) {
            const char = characters[characterId];
            let charInfo = '';

            if (char.description) {
                charInfo += `\n\n[Character: ${context.name2 || char.name}]\n${char.description}`;
            }
            if (char.personality) {
                charInfo += `\n\n[Personality]\n${char.personality}`;
            }

            if (charInfo) {
                systemContent += charInfo;
            }
        }
    }

    if (settings.includePersona && !usedPersonaMacro) {
        let personaDescription = '';

        try {
            const $personaDesc = $('#persona_description');
            if ($personaDesc.length > 0 && $personaDesc.val()) {
                personaDescription = String($personaDesc.val()).trim();
            }

            if (!personaDescription && window.power_user?.persona_description) {
                personaDescription = window.power_user.persona_description;
            }
        } catch (e) {
            debugLog('페르소나 가져오기 실패:', e);
        }

        if (context.name1 || personaDescription) {
            systemContent += `\n\n[User: ${context.name1 || 'User'}]`;
            if (personaDescription) {
                systemContent += `\n${personaDescription}`;
            }
        }
    }

    if (settings.includeChatHistory && settings.historyCount > 0 && !usedChatHistoryMacro) {
        const historyText = buildChatHistoryText(context, textToTranslate, messageId);
        if (historyText) {
            // 대화 턴으로 넣으면 모델이 번역 대신 롤플을 이어가는 경우가 있어 참고 자료로 첨부
            systemContent += `\n\n[Previous conversation - reference only, do not translate]\n${historyText}`;
        }
    }

    messages.push({ role: 'system', content: systemContent });

    const translatePrompt = replaceMacros(settings.translatePrompt, context, textToTranslate, messageId);
    const translateRequest = `${translatePrompt}\n\n${textToTranslate}`;
    messages.push({ role: 'user', content: translateRequest });

    return messages;
}

// === 코드 블록 / HTML 보호 ===
// JS-Slash-Runner 등이 렌더링하는 코드블록·HTML이 번역 중 깨지지 않도록 플레이스홀더로 치환
const FENCE_REGEX = /(^|\n)([ \t]*)(`{3,}|~{3,})[^\n]*\n[\s\S]*?\n[ \t]*\3[ \t]*(?=\n|$)/g;
const OPEN_FENCE_REGEX = /(^|\n)([ \t]*)(`{3,}|~{3,})[^\n]*\n[\s\S]*$/;
const HTML_BLOCK_REGEXES = [
    /<!DOCTYPE[\s\S]*?<\/html>/gi,
    /<html\b[\s\S]*?<\/html>/gi,
    /<script\b[\s\S]*?<\/script>/gi,
    /<style\b[\s\S]*?<\/style>/gi,
];
const PLACEHOLDER_REGEX = /\[\[\s*CODE[_\s-]?(\d+)\s*\]\]/gi;

function protectCodeBlocks(text) {
    const blocks = [];
    if (!settings.protectCode || !text) return { text, blocks };

    const keep = (block) => `[[CODE_${blocks.push(block) - 1}]]`;

    let result = String(text).replace(FENCE_REGEX, (m, lead, indent) => lead + keep(m.slice(lead.length)));
    // 닫히지 않은 코드블록(스트리밍 중단 등)은 끝까지 보호
    result = result.replace(OPEN_FENCE_REGEX, (m, lead) => {
        blocks.openIndex = blocks.length;
        return lead + keep(m.slice(lead.length));
    });
    for (const re of HTML_BLOCK_REGEXES) {
        result = result.replace(re, (m) => `\n${keep(m)}\n`);
    }
    return { text: result, blocks };
}

function restoreCodeBlocks(text, blocks) {
    if (!blocks.length) return text;
    const used = new Set();
    const openIndex = blocks.openIndex;
    // 빈 줄 정리는 코드 복원 전에 (코드 내부는 건드리지 않음)
    let result = String(text).replace(/\n{3,}/g, '\n\n').replace(PLACEHOLDER_REGEX, (m, idx, offset, str) => {
        const i = Number(idx);
        if (blocks[i] === undefined || used.has(i) || i === openIndex) return '';
        used.add(i);
        // 코드블록 펜스는 줄 시작에 있어야 마크다운이 인식하므로 앞뒤 개행 보장
        const before = offset > 0 && str[offset - 1] !== '\n' ? '\n' : '';
        const nextChar = str[offset + m.length];
        const after = nextChar !== undefined && nextChar !== '\n' ? '\n' : '';
        return before + blocks[i] + after;
    });
    // 모델이 빠뜨린 블록은 원래 순서대로 끝에 붙임
    const missing = blocks.map((b, i) => (used.has(i) || i === openIndex ? null : b)).filter(Boolean);
    // 닫히지 않은 코드블록은 뒤 내용을 전부 삼키므로 항상 맨 끝에
    if (openIndex !== undefined) missing.push(blocks[openIndex]);
    if (missing.length) {
        result = `${result.trimEnd()}\n\n${missing.join('\n\n')}`;
    }
    return result;
}

// 번역문을 텍스트 / 코드 구간으로 분리 (접기·원문병기 모드용)
function splitCodeSegments(text) {
    const segments = [];
    const source = String(text ?? '');
    const re = new RegExp(FENCE_REGEX.source, 'g');
    let last = 0;
    let m;
    const pushText = (t) => { if (t.trim()) segments.push({ type: 'text', content: t }); };
    while ((m = re.exec(source)) !== null) {
        const start = m.index + m[1].length;
        pushText(source.slice(last, start));
        segments.push({ type: 'code', content: m[0].slice(m[1].length) });
        last = re.lastIndex;
    }
    const rest = source.slice(last);
    const open = rest.match(OPEN_FENCE_REGEX);
    if (open) {
        const start = open.index + open[1].length;
        pushText(rest.slice(0, start));
        segments.push({ type: 'code', content: rest.slice(start) });
    } else {
        pushText(rest);
    }
    return segments;
}

// 히스토리/참조용 텍스트에서 코드블록 제거 (토큰 절약 + 혼동 방지)
function stripCodeForContext(text) {
    if (!settings.protectCode || !text) return text;
    let result = String(text).replace(FENCE_REGEX, '$1[code omitted]').replace(OPEN_FENCE_REGEX, '$1[code omitted]');
    for (const re of HTML_BLOCK_REGEXES) result = result.replace(re, '[code omitted]');
    return result;
}

// 사용할 API/모델 결정
function resolveApiAndModel() {
    const currentSource = $('#chat_completion_source').val();
    const apiToUse = settings.apiProvider !== 'default' ? settings.apiProvider : currentSource;

    let modelToUse = settings.apiModel;
    if (modelToUse === CUSTOM_MODEL_VALUE || settings.apiProvider === 'custom') {
        modelToUse = (settings.customModel || '').trim();
        if (!modelToUse && apiToUse === 'custom') {
            modelToUse = oai_settings.custom_model || $('#custom_model_id').val() || '';
        }
        if (!modelToUse) {
            throw new Error('모델 ID를 직접 입력해주세요.');
        }
    } else if (modelToUse === 'default') {
        if (apiToUse === 'custom') {
            modelToUse = oai_settings.custom_model || $('#custom_model_id').val() || null;
        } else {
            const modelSelector = getModelSelectorForApi(apiToUse);
            modelToUse = modelSelector ? $(modelSelector).val() : null;
        }
    }

    return { apiToUse, modelToUse };
}

// 커스텀(OpenAI 호환) 연결 파라미터 구성
function getCustomConnectionParams() {
    const usingOwnCustom = settings.apiProvider === 'custom';
    const url = (usingOwnCustom && settings.customUrl?.trim()) || oai_settings.custom_url || '';
    if (!url) {
        throw new Error('커스텀 엔드포인트 URL이 설정되지 않았습니다.');
    }

    let headers = usingOwnCustom ? (settings.customHeaders || '') : substituteParams(oai_settings.custom_include_headers || '');
    const key = usingOwnCustom ? (settings.customApiKey || '').trim() : '';
    if (key) {
        // 백엔드에서 추가 헤더가 기본 Authorization 헤더를 덮어씀
        headers = `Authorization: ${JSON.stringify('Bearer ' + key)}\n${headers}`;
    }

    return {
        custom_url: url,
        custom_include_headers: headers,
        custom_include_body: usingOwnCustom ? (settings.customBody || '') : substituteParams(oai_settings.custom_include_body || ''),
        custom_exclude_body: usingOwnCustom ? '' : substituteParams(oai_settings.custom_exclude_body || ''),
    };
}

function applyProviderSpecificParams(parameters, apiToUse) {
    if (apiToUse === 'vertexai') {
        parameters.vertexai_auth_mode = oai_settings.vertexai_auth_mode || 'express';
        parameters.vertexai_region = settings.vertexai_region || oai_settings.vertexai_region || 'global';

        if (parameters.vertexai_auth_mode === 'express' && oai_settings.vertexai_express_project_id) {
            parameters.vertexai_express_project_id = oai_settings.vertexai_express_project_id;
        }
    }

    if (apiToUse === 'custom') {
        Object.assign(parameters, getCustomConnectionParams());
    }
}

// 커스텀 엔드포인트에서 모델 목록 불러오기
async function fetchCustomModels() {
    const params = getCustomConnectionParams();
    const response = await fetch('/api/backends/chat-completions/status', {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify({ chat_completion_source: 'custom', ...params }),
    });
    if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
    }
    const data = await response.json();
    const list = Array.isArray(data?.data) ? data.data : (Array.isArray(data) ? data : []);
    return list.map(m => (typeof m === 'string' ? m : m?.id)).filter(Boolean).sort();
}

async function callLLMAPI(textToTranslate, messageId = -1) {
    const context = getContext();
    const { apiToUse, modelToUse } = resolveApiAndModel();

    const apiKeyMap = {
        openai: SECRET_KEYS.OPENAI,
        claude: SECRET_KEYS.CLAUDE,
        makersuite: SECRET_KEYS.MAKERSUITE,
        cohere: SECRET_KEYS.COHERE,
    };

    if (apiKeyMap[apiToUse] && !secret_state[apiKeyMap[apiToUse]]) {
        throw new Error(`${apiToUse.toUpperCase()} API 키가 설정되지 않았습니다.`);
    }

    const protectedText = protectCodeBlocks(textToTranslate);
    if (protectedText.blocks.length && !protectedText.text.replace(PLACEHOLDER_REGEX, '').trim()) {
        // 코드만 있는 메시지는 번역할 게 없음
        return textToTranslate;
    }
    const messages = buildContextMessages(context, protectedText.text, messageId);

    if (settings.prefillEnabled && settings.prefillContent) {
        messages.push({ role: 'assistant', content: settings.prefillContent });
    }

    const parameters = /** @type {Record<string, any>} */ ({
        model: modelToUse,
        messages,
        temperature: settings.temperature,
        stream: false,
        chat_completion_source: apiToUse,
    });

    if (settings.maxTokens > 0) {
        parameters.max_tokens = settings.maxTokens;
    }

    applyProviderSpecificParams(parameters, apiToUse);

    try {
        const response = await fetch('/api/backends/chat-completions/generate', {
            method: 'POST',
            headers: { ...getRequestHeaders(), 'Content-Type': 'application/json' },
            body: JSON.stringify(parameters)
        });

        if (!response.ok) {
            const errorData = await response.json().catch(() => ({}));
            throw new Error(errorData.error?.message || `HTTP ${response.status}`);
        }

        const data = await response.json();
        let result = extractTranslationResult(data, apiToUse);
        if (settings.prefillEnabled && settings.prefillContent && result.startsWith(settings.prefillContent)) {
            result = result.substring(settings.prefillContent.length).trim();
        }
        return restoreCodeBlocks(result, protectedText.blocks);
    } catch (error) {
        console.error('LLM번역기+: API 호출 실패', error);
        throw error;
    }
}

function extractTranslationResult(data, provider) {
    let result;

    if (data.choices?.[0]?.message?.content) {
        result = data.choices[0].message.content;
    } else if (data.content?.[0]?.text) {
        result = data.content[0].text;
    } else if (data.candidates?.[0]?.content) {
        result = data.candidates[0].content;
    } else if (typeof data === 'string') {
        result = data;
    }

    if (!result) {
        throw new Error('번역 응답이 비어있습니다.');
    }

    return result.trim();
}

function getModelSelectorForApi(api) {
    const selectors = {
        openai: '#model_openai_select',
        claude: '#model_claude_select',
        openrouter: '#model_openrouter_select',
        makersuite: '#model_google_select',
        vertexai: '#model_vertexai_select',
        cohere: '#model_cohere_select',
        deepseek: '#model_deepseek_select',
        groq: '#model_groq_select',
    };
    return selectors[api] || null;
}

async function translateMessage(messageId, forceTranslate = false) {
    const context = getContext();
    const message = context.chat[messageId];

    if (!message) return;

    if (typeof message.extra !== 'object') {
        message.extra = {};
    }

    if (translationInProgress[messageId]) {
        showToast('번역이 이미 진행 중입니다.', 'warning');
        return;
    }

    translationInProgress[messageId] = true;
    updateTranslateButtonState(messageId, true);

    try {
        const originalText = substituteParams(message.mes, context.name1, message.name);

        if (!forceTranslate) {
            const cachedTranslation = await getTranslationFromCache(originalText);
            if (cachedTranslation) {
                message.extra.display_text = formatTranslation(originalText, cachedTranslation);
                message.extra.bw_original = originalText;
                message.extra.bw_translation = cachedTranslation;
                updateMessageBlock(messageId, message);
                if (settings.showTranslateBtn) {
                    addTranslateButton(messageId);
                }
                await context.saveChat();
                showToast('캐시에서 번역을 불러왔습니다.', 'info');
                return;
            }
        }

        showToast(`메시지 #${messageId} 번역 시작...`, 'info');
        const translation = await callLLMAPI(originalText, messageId);
        await saveTranslationToCache(originalText, translation);

        message.extra.display_text = formatTranslation(originalText, translation);
        message.extra.bw_original = originalText;
        message.extra.bw_translation = translation;
        updateMessageBlock(messageId, message);
        if (settings.showTranslateBtn) {
            addTranslateButton(messageId);
        }
        await context.saveChat();

        showToast(`메시지 #${messageId} 번역 완료!`, 'success');
        playTranslationCompleteSound();

    } catch (error) {
        console.error('LLM번역기+: 번역 실패', error);
        showToast(`번역 실패: ${error.message}`, 'error');
    } finally {
        translationInProgress[messageId] = false;
        if (settings.showTranslateBtn) {
            addTranslateButton(messageId);
        }
        updateTranslateButtonState(messageId, false);
    }
}

function formatTranslation(original, translation) {
    switch (settings.displayMode) {
        case 'replace':
            return translation;
        case 'both': {
            // 코드블록은 HTML 박스 밖에 원본 그대로 두어야 JS-Slash-Runner 등이 정상 렌더링함
            const segments = splitCodeSegments(translation);
            const hasCode = segments.some(seg => seg.type === 'code');
            const textOnly = segments.filter(seg => seg.type === 'text').map(seg => seg.content.trim()).join('\n\n');
            const originalText = hasCode ? stripCodeForContext(original) : original;
            const box = textOnly.trim() ? `<div class="bw-translation-block">
                <div class="bw-translation-header">
                    <i class="fa-solid fa-language"></i> 번역
                </div>
                <div class="bw-translation-text">${escapeHtml(textOnly)}</div>
                <div class="bw-original-text">
                    <i class="fa-solid fa-file-lines"></i> 원문: ${escapeHtml(originalText)}
                </div>
            </div>` : '';
            if (!hasCode) return box;
            const codes = segments.filter(seg => seg.type === 'code').map(seg => seg.content);
            return [box, ...codes].filter(Boolean).join('\n\n');
        }
        case 'folded':
            return formatFoldedTranslation(original, translation);
        default:
            return translation;
    }
}

function formatFoldedTranslation(original, translation) {
    const transSegments = splitCodeSegments(translation);
    if (transSegments.some(seg => seg.type === 'code')) {
        // 코드블록은 접지 않고 원본 그대로, 텍스트 구간만 원문과 짝지어 접기
        const origTexts = splitCodeSegments(original).filter(seg => seg.type === 'text').map(seg => seg.content);
        let textIdx = 0;
        return transSegments.map(seg => {
            if (seg.type === 'code') return `\n\n${seg.content.trim()}\n\n`;
            const orig = origTexts[textIdx++] ?? '';
            return formatFoldedPlain(orig, seg.content);
        }).join('');
    }
    return formatFoldedPlain(original, translation);
}

function formatFoldedPlain(original, translation) {
    const normalizeText = (text) => String(text ?? '').replace(/<br\s*\/?>/gi, '\n');

    const origParas = normalizeText(original).split(/\n\s*\n/).map(p => p.trim()).filter(p => p.length > 0);
    const transParas = normalizeText(translation).split(/\n\s*\n/).map(p => p.trim()).filter(p => p.length > 0);

    if (origParas.length !== transParas.length || origParas.length === 0) {
        const transHtml = normalizeText(translation).replace(/\n/g, '<br>');
        const origHtml = normalizeText(original).replace(/\n/g, '<br>');
        return '<details class="bw-fold-details" style="margin-bottom:1em;">' +
            '<summary class="bw-fold-summary" style="list-style:none;">' +
                '<span class="bw-fold-trans">' + transHtml + '</span>' +
            '</summary>' +
            '<span class="bw-fold-orig">' + origHtml + '</span>' +
        '</details>';
    }

    const parts = [];
    for (let i = 0; i < transParas.length; i++) {
        const transLine = transParas[i].replace(/\n/g, '<br>');
        const origLine = origParas[i].replace(/\n/g, '<br>');

        parts.push(
            '<details class="bw-fold-details" style="margin-bottom:1em;">' +
                '<summary class="bw-fold-summary" style="list-style:none;">' +
                    '<span class="bw-fold-trans">' + transLine + '</span>' +
                '</summary>' +
                '<span class="bw-fold-orig">' + origLine + '</span>' +
            '</details>'
        );
    }

    return parts.join('');
}

function updateTranslateButtonState(messageId, isTranslating) {
    let btn = document.querySelector(`.mes[mesid="${messageId}"] .bw-translate-btn`);

    if (!btn && settings.showTranslateBtn) {
        addTranslateButton(messageId);
        btn = document.querySelector(`.mes[mesid="${messageId}"] .bw-translate-btn`);
    }

    if (btn) {
        if (isTranslating) {
            btn.classList.add('translating');
            btn.innerHTML = '<i class="fa-solid fa-hourglass-half"></i>';
        } else {
            btn.classList.remove('translating');
            btn.innerHTML = '<i class="fa-solid fa-language"></i>';
        }
    }
}

async function toggleTranslation(messageId) {
    const context = getContext();
    const message = context.chat[messageId];

    if (!message?.extra?.bw_original || !message?.extra?.bw_translation) {
        showToast('번역된 내용이 없습니다.', 'warning');
        return;
    }

    const textBlock = $(`#chat .mes[mesid="${messageId}"] .mes_text`);
    const isShowingOriginal = textBlock.data('bw-showing-original');

    if (isShowingOriginal) {
        message.extra.display_text = formatTranslation(
            message.extra.bw_original,
            message.extra.bw_translation
        );
        textBlock.data('bw-showing-original', false);
    } else {
        message.extra.display_text = message.extra.bw_original;
        textBlock.data('bw-showing-original', true);
    }

    updateMessageBlock(messageId, message);
    if (settings.showTranslateBtn) {
        addTranslateButton(messageId);
    }
}

async function translateAllMessages() {
    const context = getContext();
    const chat = context.chat;

    if (!chat || chat.length === 0) {
        showToast('번역할 메시지가 없습니다.', 'warning');
        return;
    }

    const confirm = await callGenericPopup(
        '모든 메시지를 번역하시겠습니까?',
        POPUP_TYPE.CONFIRM
    );

    if (!confirm) return;

    showToast('전체 번역을 시작합니다...', 'info');

    let translated = 0;
    let failed = 0;

    for (let i = 0; i < chat.length; i++) {
        const message = chat[i];

        if (message.extra?.bw_translation) {
            continue;
        }

        try {
            await translateMessage(i, false);
            translated++;
            await new Promise(resolve => setTimeout(resolve, 500));
        } catch (error) {
            failed++;
        }
    }

    showToast(`번역 완료: ${translated}개 성공, ${failed}개 실패`, 'success');
}

async function clearAllTranslations() {
    const context = getContext();
    const chat = context.chat;

    const confirm = await callGenericPopup(
        '모든 번역을 초기화하시겠습니까?',
        POPUP_TYPE.CONFIRM
    );

    if (!confirm) return;

    for (let i = 0; i < chat.length; i++) {
        const message = chat[i];
        if (message.extra) {
            delete message.extra.display_text;
            delete message.extra.bw_original;
            delete message.extra.bw_translation;
        }
        updateMessageBlock(i, message);
        if (settings.showTranslateBtn) {
            addTranslateButton(i);
        }
    }

    await context.saveChat();
    showToast('모든 번역이 초기화되었습니다.', 'success');
}

async function editTranslation(messageId) {
    const context = getContext();
    const message = context.chat[messageId];

    if (!message?.extra?.bw_translation || !message?.extra?.bw_original) {
        showToast('수정할 번역문이 없습니다.', 'warning');
        return;
    }

    const mesBlock = $(`.mes[mesid="${messageId}"]`);
    if (mesBlock.hasClass('bw-translation-editing')) return;

    const mesText = mesBlock.find('.mes_text');
    const originalText = message.extra.bw_original;
    const currentTranslation = message.extra.bw_translation;
    const isShowingOriginal = mesText.data('bw-showing-original');

    mesBlock.addClass('bw-translation-editing');
    mesBlock.find('.mes_buttons').hide();

    const editTextarea = $('<textarea>')
        .addClass('edit_textarea bw-translation-edit-textarea')
        .val(currentTranslation);

    const editButtons = $('<div>').addClass('bw-translation-edit-buttons');
    const saveButton = $('<div>')
        .addClass('bw-translation-edit-done interactable fa-solid fa-check-circle')
        .attr('title', '저장');
    const cancelButton = $('<div>')
        .addClass('bw-translation-edit-cancel interactable fa-solid fa-times-circle')
        .attr('title', '취소');

    editButtons.append(saveButton, cancelButton);

    mesText.hide();
    mesText.after(editTextarea);
    editTextarea.before(editButtons);

    const cleanupEditUi = () => {
        editTextarea.remove();
        editButtons.remove();
        mesText.show();
        mesBlock.removeClass('bw-translation-editing');
        mesBlock.find('.mes_buttons').show();
    };

    cancelButton.on('click', () => {
        cleanupEditUi();
    });

    saveButton.on('click', async () => {
        const newTranslation = String(editTextarea.val() ?? '').trim();

        if (!newTranslation) {
            await deleteTranslation(messageId);
            cleanupEditUi();
            return;
        }

        if (newTranslation !== currentTranslation) {
            message.extra.bw_translation = newTranslation;
            message.extra.display_text = isShowingOriginal
                ? originalText
                : formatTranslation(originalText, newTranslation);

            updateMessageBlock(messageId, message);
            if (settings.showTranslateBtn) {
                addTranslateButton(messageId);
            }
            const newTextBlock = $(`#chat .mes[mesid="${messageId}"] .mes_text`);
            newTextBlock.data('bw-showing-original', !!isShowingOriginal);

            await context.saveChat();
            await saveTranslationToCache(originalText, newTranslation);
            showToast('번역문이 수정되었습니다.', 'success');
        } else {
            showToast('번역 내용이 변경되지 않았습니다.', 'info');
        }

        cleanupEditUi();
    });

    editTextarea.focus();
}

async function deleteTranslation(messageId) {
    const context = getContext();
    const message = context.chat[messageId];

    if (!message?.extra?.bw_translation) {
        showToast('삭제할 번역문이 없습니다.', 'warning');
        return;
    }

    const originalText = message.extra.bw_original || null;

    delete message.extra.display_text;
    delete message.extra.bw_original;
    delete message.extra.bw_translation;

    updateMessageBlock(messageId, message);
    if (settings.showTranslateBtn) {
        addTranslateButton(messageId);
    }
    await context.saveChat();

    if (originalText) {
        await deleteTranslationFromCache(originalText);
    }

    showToast('번역문이 삭제되었습니다.', 'success');
}

function addTranslateButton(mesId) {
    const mesElement = document.querySelector(`.mes[mesid="${mesId}"]`);
    if (!mesElement) return;

    let extraButtons = mesElement.querySelector('.extraMesButtons');
    if (!extraButtons) {
        const mesButtons = mesElement.querySelector('.mes_buttons');
        if (mesButtons) {
            extraButtons = document.createElement('div');
            extraButtons.className = 'extraMesButtons';
            mesButtons.appendChild(extraButtons);
        }
    }
    if (!extraButtons) return;

    let translateBtn = extraButtons.querySelector('.bw-translate-btn');
    let toggleBtn = extraButtons.querySelector('.bw-toggle-btn');
    let editBtn = extraButtons.querySelector('.bw-edit-btn');
    let deleteBtn = extraButtons.querySelector('.bw-delete-btn');

    if (!translateBtn) {
        translateBtn = document.createElement('div');
        translateBtn.className = 'bw-translate-btn mes_button';
        translateBtn.title = '번역 (LLM번역기+)';
        translateBtn.innerHTML = '<i class="fa-solid fa-language"></i>';
        translateBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            const msgId = parseInt(mesId);
            if (translationInProgress[msgId]) {
                showToast('번역이 이미 진행 중입니다.', 'warning');
                return;
            }
            translateMessage(msgId);
        });
    }

    if (!toggleBtn) {
        toggleBtn = document.createElement('div');
        toggleBtn.className = 'bw-toggle-btn mes_button fa-solid fa-arrows-rotate';
        toggleBtn.title = '원문/번역 전환';
        toggleBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            toggleTranslation(parseInt(mesId));
        });
    }

    if (!editBtn) {
        editBtn = document.createElement('div');
        editBtn.className = 'bw-edit-btn mes_button fa-solid fa-pen-to-square';
        editBtn.title = '번역문 수정';
        editBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            editTranslation(parseInt(mesId));
        });
    }

    if (!deleteBtn) {
        deleteBtn = document.createElement('div');
        deleteBtn.className = 'bw-delete-btn mes_button fa-solid fa-trash';
        deleteBtn.title = '번역문 삭제';
        deleteBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            deleteTranslation(parseInt(mesId));
        });
    }

    translateBtn.remove();
    if (toggleBtn) toggleBtn.remove();
    editBtn.remove();
    deleteBtn.remove();

    extraButtons.prepend(translateBtn, toggleBtn, editBtn, deleteBtn);
}

function initTabs() {
    const tabs = document.querySelectorAll('.bw-tab');
    const contents = document.querySelectorAll('.bw-tab-content');

    tabs.forEach(tab => {
        tab.addEventListener('click', () => {
            const targetTab = tab.dataset.tab;

            tabs.forEach(t => t.classList.remove('active'));
            contents.forEach(c => c.classList.remove('active'));

            tab.classList.add('active');
            document.querySelector(`.bw-tab-content[data-tab="${targetTab}"]`).classList.add('active');
        });
    });
}

function toggleDarkMode() {
    settings.darkMode = !settings.darkMode;
    applyTheme();
    saveSettings({ darkMode: settings.darkMode });

    const icon = document.querySelector('#bw-theme-toggle i');
    if (icon) {
        icon.className = settings.darkMode ? 'fa-solid fa-sun' : 'fa-solid fa-moon';
    }
}

function applyTheme() {
    const container = document.querySelector('.bw-settings');
    if (container) {
        if (settings.darkMode) {
            container.classList.add('bw-dark');
        } else {
            container.classList.remove('bw-dark');
        }
    }
}

function exportSettings() {
    // API 키는 내보내지 않음
    const { customApiKey, ...exportable } = settings;
    const dataStr = JSON.stringify(exportable, null, 2);
    const blob = new Blob([dataStr], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'llm-translator-plus-settings.json';
    a.click();
    URL.revokeObjectURL(url);
    showToast('설정이 내보내졌습니다.', 'success');
}

function importSettings(file) {
    const reader = new FileReader();
    reader.onload = (e) => {
        try {
            const imported = JSON.parse(e.target.result);
            const merged = { ...getDefaultSettings(), ...imported };
            if (!imported.customApiKey) merged.customApiKey = settings.customApiKey || '';
            saveSettings(merged);
            loadSettingsUI();
            applyTheme();
            showToast('설정을 불러왔습니다.', 'success');
        } catch (error) {
            showToast('설정 파일을 읽을 수 없습니다.', 'error');
        }
    };
    reader.readAsText(file);
}

function bindSettingsEvents() {
    $('#bw-theme-toggle').on('click', (e) => {
        e.stopPropagation();
        toggleDarkMode();
    });

    $('#bw-enabled').on('change', function() {
        saveSettings({ enabled: $(this).prop('checked') });
    });

    $('#bw-auto-translate').on('change', function() {
        saveSettings({ autoTranslate: $(this).prop('checked') });
    });

    $('#bw-auto-translate-user').on('change', function() {
        saveSettings({ autoTranslateUser: $(this).prop('checked') });
    });

    $('#bw-auto-translate-after-image-gen').on('change', function() {
        saveSettings({ autoTranslateAfterImageGen: $(this).prop('checked') });
    });

    $('#bw-include-persona').on('change', function() {
        saveSettings({ includePersona: $(this).prop('checked') });
        updateMacroList();
    });

    $('#bw-include-char-desc').on('change', function() {
        saveSettings({ includeCharDescription: $(this).prop('checked') });
        updateMacroList();
    });

    $('#bw-include-history').on('change', function() {
        saveSettings({ includeChatHistory: $(this).prop('checked') });
        updateMacroList();
    });

    $('#bw-history-count').on('change', function() {
        saveSettings({ historyCount: parseInt($(this).val()) || 10 });
    });

    $('#bw-api-provider').on('change', function() {
        const normalized = normalizeProvider($(this).val());
        saveSettings({ apiProvider: normalized });
        if (normalized !== $(this).val()) {
            $(this).val(normalized);
        }
        updateModelList();
    });

    $('#bw-protect-code').on('change', function() {
        saveSettings({ protectCode: $(this).prop('checked') });
    });

    $('#bw-api-model').on('change', function() {
        saveSettings({ apiModel: $(this).val() });
        updateCustomFieldsVisibility();
    });

    $('#bw-custom-model').on('input change', function() {
        saveSettings({ customModel: String($(this).val()).trim() });
    });

    $('#bw-custom-url').on('input change', function() {
        saveSettings({ customUrl: String($(this).val()).trim() });
    });

    $('#bw-custom-key').on('input change', function() {
        saveSettings({ customApiKey: String($(this).val()).trim() });
    });

    $('#bw-custom-headers').on('input change', function() {
        saveSettings({ customHeaders: String($(this).val()) });
    });

    $('#bw-custom-body').on('input change', function() {
        saveSettings({ customBody: String($(this).val()) });
    });

    $('#bw-fetch-models').on('click', async function() {
        const $btn = $(this);
        $btn.prop('disabled', true).find('i').addClass('fa-spin');
        try {
            const models = await fetchCustomModels();
            const $list = $('#bw-custom-model-list').empty();
            models.forEach(id => $list.append($('<option>').attr('value', id)));
            showToast(models.length ? `모델 ${models.length}개를 불러왔습니다. 입력칸을 클릭해 선택하세요.` : '모델 목록이 비어있습니다.', models.length ? 'success' : 'warning');
        } catch (error) {
            showToast(`모델 목록 불러오기 실패: ${error.message}`, 'error');
        } finally {
            $btn.prop('disabled', false).find('i').removeClass('fa-spin');
        }
    });

    $('#bw-max-tokens').on('change', function() {
        saveSettings({ maxTokens: parseInt($(this).val()) || 0 });
    });

    $('#bw-temperature').on('change', function() {
        saveSettings({ temperature: parseFloat($(this).val()) || 0.3 });
    });

    $('#bw-system-prompt').on('change', function() {
        saveSettings({ systemPrompt: $(this).val() });
    });

    $('#bw-translate-prompt').on('change', function() {
        saveSettings({ translatePrompt: $(this).val() });
    });

    $('#bw-show-input-btn').on('change', function() {
        saveSettings({ showInputBtn: $(this).prop('checked') });
        refreshTranslateButtons();
    });

    $('#bw-input-translate-prompt').on('change', function() {
        saveSettings({ inputTranslatePrompt: $(this).val() });
    });

    $('#bw-prefill-enabled').on('change', function() {
        saveSettings({ prefillEnabled: $(this).prop('checked') });
    });

    $('#bw-prefill-content').on('change', function() {
        saveSettings({ prefillContent: $(this).val() });
    });

    $('#bw-reset-prompt').on('click', function() {
        const defaults = getDefaultSettings();
        saveSettings({
            systemPrompt: defaults.systemPrompt,
            translatePrompt: defaults.translatePrompt,
            inputTranslatePrompt: defaults.inputTranslatePrompt,
            prefillEnabled: defaults.prefillEnabled,
            prefillContent: defaults.prefillContent
        });
        $('#bw-system-prompt').val(defaults.systemPrompt);
        $('#bw-translate-prompt').val(defaults.translatePrompt);
        $('#bw-input-translate-prompt').val(defaults.inputTranslatePrompt);
        $('#bw-prefill-enabled').prop('checked', defaults.prefillEnabled);
        $('#bw-prefill-content').val(defaults.prefillContent);
        showToast('프롬프트가 초기화되었습니다.', 'success');
    });

    $('#bw-preset-apply').on('click', function() {
        const selected = $('#bw-preset-select').val();
        if (!selected) {
            showToast('프리셋을 선택해주세요.', 'warning');
            return;
        }
        applyPreset(selected);
    });

    $('#bw-preset-save').on('click', async function() {
        const result = await callGenericPopup('프리셋 이름을 입력하세요:', POPUP_TYPE.INPUT, '');
        if (result && result.trim()) {
            saveCurrentAsPreset(result.trim());
        }
    });

    $('#bw-preset-delete').on('click', async function() {
        const selected = $('#bw-preset-select').val();
        if (!selected) {
            showToast('삭제할 프리셋을 선택해주세요.', 'warning');
            return;
        }
        const confirm = await callGenericPopup(`"${selected}" 프리셋을 삭제하시겠습니까?`, POPUP_TYPE.CONFIRM);
        if (confirm) {
            deletePreset(selected);
        }
    });

    $('#bw-preset-export').on('click', function() {
        const selected = $('#bw-preset-select').val();
        if (selected) {
            exportPreset(selected);
        } else {
            exportAllPresets();
        }
    });

    $('#bw-preset-import').on('click', function() {
        $('#bw-preset-import-file').trigger('click');
    });

    $('#bw-preset-import-file').on('change', function(e) {
        if (e.target.files.length > 0) {
            importPreset(e.target.files[0]);
            $(this).val('');
        }
    });

    $('#bw-display-mode').on('change', function() {
        saveSettings({ displayMode: $(this).val() });
    });

    $('#bw-show-translate-btn').on('change', function() {
        saveSettings({ showTranslateBtn: $(this).prop('checked') });
        refreshTranslateButtons();
    });

    $('#bw-play-sound').on('change', function() {
        saveSettings({ playSoundOnComplete: $(this).prop('checked') });
    });

    $('#bw-translate-all').on('click', translateAllMessages);
    $('#bw-clear-translations').on('click', clearAllTranslations);

    $('#bw-export-settings').on('click', exportSettings);

    $('#bw-import-settings').on('click', function() {
        $('#bw-import-file').trigger('click');
    });

    $('#bw-import-file').on('change', function(e) {
        if (e.target.files.length > 0) {
            importSettings(e.target.files[0]);
            $(this).val('');
        }
    });
}

function updateModelList() {
    const provider = normalizeProvider(settings.apiProvider);
    const $modelSelect = $('#bw-api-model');

    if (provider !== settings.apiProvider) {
        saveSettings({ apiProvider: provider });
        $('#bw-api-provider').val(provider);
    }

    $modelSelect.empty();
    $modelSelect.append('<option value="default">기본 (현재 모델)</option>');

    if (provider !== 'default' && API_MODELS[provider]) {
        API_MODELS[provider].forEach(model => {
            $modelSelect.append(`<option value="${model}">${model}</option>`);
        });
    }
    $modelSelect.append(`<option value="${CUSTOM_MODEL_VALUE}">직접 입력...</option>`);

    const isCustomProvider = provider === 'custom';
    if (isCustomProvider) {
        // 커스텀 연결은 항상 모델 ID를 직접 입력
        $modelSelect.closest('.bw-select-item').hide();
    } else {
        $modelSelect.closest('.bw-select-item').show();
    }

    let modelValue = settings.apiModel;
    if (!$modelSelect.find(`option[value="${CSS.escape(String(modelValue))}"]`).length) {
        // 목록에 없는 모델이면 직접 입력으로 전환
        if (modelValue && modelValue !== 'default') {
            saveSettings({ customModel: settings.customModel || modelValue, apiModel: CUSTOM_MODEL_VALUE });
        } else {
            saveSettings({ apiModel: 'default' });
        }
        modelValue = settings.apiModel;
    }
    $modelSelect.val(modelValue);

    updateCustomFieldsVisibility();
}

function updateCustomFieldsVisibility() {
    const isCustomProvider = settings.apiProvider === 'custom';
    const showModelInput = isCustomProvider || settings.apiModel === CUSTOM_MODEL_VALUE;
    $('#bw-custom-model-wrapper').toggle(showModelInput);
    $('#bw-custom-api-wrapper').toggle(isCustomProvider);
    $('#bw-fetch-models').toggle(isCustomProvider);
    $('#bw-custom-model').val(settings.customModel || '');
    $('#bw-custom-url').val(settings.customUrl || '');
    $('#bw-custom-key').val(settings.customApiKey || '');
    $('#bw-custom-headers').val(settings.customHeaders || '');
    $('#bw-custom-body').val(settings.customBody || '');
}

function refreshTranslateButtons() {
    document.querySelectorAll('.bw-translate-btn, .bw-toggle-btn, .bw-edit-btn, .bw-delete-btn').forEach(btn => btn.remove());

    if (settings.showTranslateBtn) {
        document.querySelectorAll('.mes').forEach(mes => {
            const mesId = mes.getAttribute('mesid');
            if (mesId) addTranslateButton(mesId);
        });
    }

    refreshInputTranslateButton();
}

function refreshInputTranslateButton() {
    $('#bw-input-translate-btn').remove();

    if (!settings.showInputBtn) return;

    const sendBtn = document.getElementById('send_but');
    if (!sendBtn) return;

    const translateBtn = document.createElement('div');
    translateBtn.id = 'bw-input-translate-btn';
    translateBtn.className = 'fa-solid fa-language interactable';
    translateBtn.title = '입력 번역';
    translateBtn.style.cssText = 'cursor: pointer; font-size: 1.1em; padding: 5px; margin-right: 5px; color: var(--SmartThemeBodyColor);';

    translateBtn.addEventListener('click', translateInputText);

    sendBtn.parentElement.insertBefore(translateBtn, sendBtn);
}

async function translateInputText() {
    if (inputTranslationInProgress) {
        showToast('번역이 이미 진행 중입니다.', 'warning');
        return;
    }

    const $textarea = $('#send_textarea');
    const text = $textarea.val()?.trim();

    if (!text) {
        showToast('번역할 텍스트가 없습니다.', 'warning');
        return;
    }

    inputTranslationInProgress = true;

    const btn = document.getElementById('bw-input-translate-btn');
    if (btn) {
        btn.classList.remove('fa-language');
        btn.classList.add('fa-hourglass-half');
    }

    try {
        const translation = await callLLMAPIForInput(text);
        $textarea.val(translation);
        $textarea.trigger('input'); 
        showToast('입력 번역 완료', 'success');
    } catch (error) {
        console.error('입력 번역 실패:', error);
        showToast('입력 번역 실패: ' + error.message, 'error');
    } finally {
        inputTranslationInProgress = false;
        if (btn) {
            btn.classList.remove('fa-hourglass-half');
            btn.classList.add('fa-language');
        }
    }
}

async function callLLMAPIForInput(textToTranslate) {
    const context = getContext();
    const { apiToUse, modelToUse } = resolveApiAndModel();

    const systemPrompt = replaceMacros(settings.systemPrompt, context, textToTranslate);
    const messages = [
        { role: 'system', content: systemPrompt }
    ];

    const inputPrompt = replaceMacros(settings.inputTranslatePrompt, context, textToTranslate);
    const protectedInput = protectCodeBlocks(textToTranslate);
    const translateRequest = `${inputPrompt}\n\n${protectedInput.text}`;
    messages.push({ role: 'user', content: translateRequest });

    if (settings.prefillEnabled && settings.prefillContent) {
        messages.push({ role: 'assistant', content: settings.prefillContent });
    }

    const parameters = /** @type {Record<string, any>} */ ({
        model: modelToUse,
        messages,
        temperature: settings.temperature,
        stream: false,
        chat_completion_source: apiToUse,
    });

    if (settings.maxTokens > 0) {
        parameters.max_tokens = settings.maxTokens;
    }

    applyProviderSpecificParams(parameters, apiToUse);

    try {
        const response = await fetch('/api/backends/chat-completions/generate', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify(parameters),
        });

        if (!response.ok) {
            throw new Error(`API 오류: ${response.status}`);
        }

        const data = await response.json();

        let result = data?.choices?.[0]?.message?.content || data?.content || '';
        if (settings.prefillEnabled && settings.prefillContent && result.startsWith(settings.prefillContent)) {
            result = result.substring(settings.prefillContent.length).trim();
        }

        return restoreCodeBlocks(result, protectedInput.blocks);
    } catch (error) {
        throw error;
    }
}

function updateMacroList() {
    const $macroList = $('#bw-macro-list');
    if (!$macroList.length) return;

    let html = '';
    html += '<code>{{char}}</code> 캐릭터 이름 &nbsp;|&nbsp;';
    html += '<code>{{user}}</code> 유저 이름';

    const conditionalMacros = [];

    if (settings.includeCharDescription) {
        conditionalMacros.push('<code>{{char_description}}</code> 캐릭터 설명');
        conditionalMacros.push('<code>{{char_personality}}</code> 캐릭터 성격');
    }

    if (settings.includePersona) {
        conditionalMacros.push('<code>{{persona}}</code> 유저 페르소나');
    }

    if (settings.includeChatHistory) {
        conditionalMacros.push('<code>{{chat_history}}</code> 채팅 히스토리');
    }

    if (conditionalMacros.length > 0) {
        html += '<br>' + conditionalMacros.join(' &nbsp;|&nbsp; ');
    }

    $macroList.html(html);
}

function loadSettingsUI() {
    $('#bw-enabled').prop('checked', settings.enabled);
    $('#bw-auto-translate').prop('checked', settings.autoTranslate);
    $('#bw-auto-translate-user').prop('checked', settings.autoTranslateUser || false);
    $('#bw-auto-translate-after-image-gen').prop('checked', settings.autoTranslateAfterImageGen || false);
    $('#bw-include-persona').prop('checked', settings.includePersona);
    $('#bw-include-char-desc').prop('checked', settings.includeCharDescription);
    $('#bw-include-history').prop('checked', settings.includeChatHistory);
    $('#bw-history-count').val(settings.historyCount);
    const normalizedProvider = normalizeProvider(settings.apiProvider);
    if (normalizedProvider !== settings.apiProvider) {
        saveSettings({ apiProvider: normalizedProvider });
    }
    $('#bw-api-provider').val(normalizedProvider);
    $('#bw-max-tokens').val(settings.maxTokens);
    $('#bw-temperature').val(settings.temperature);
    $('#bw-system-prompt').val(settings.systemPrompt);
    $('#bw-translate-prompt').val(settings.translatePrompt);
    $('#bw-input-translate-prompt').val(settings.inputTranslatePrompt || getDefaultSettings().inputTranslatePrompt);
    $('#bw-prefill-enabled').prop('checked', settings.prefillEnabled || false);
    $('#bw-prefill-content').val(settings.prefillContent || getDefaultSettings().prefillContent);
    $('#bw-show-input-btn').prop('checked', settings.showInputBtn || false);
    $('#bw-display-mode').val(settings.displayMode);
    $('#bw-protect-code').prop('checked', settings.protectCode !== false);
    $('#bw-show-translate-btn').prop('checked', settings.showTranslateBtn);
    $('#bw-play-sound').prop('checked', settings.playSoundOnComplete || false);

    const icon = document.querySelector('#bw-theme-toggle i');
    if (icon) {
        icon.className = settings.darkMode ? 'fa-solid fa-sun' : 'fa-solid fa-moon';
    }

    updateModelList();
    updateMacroList();
    updatePresetList();
}

// === 이벤트 핸들러 ===
function onMessageRendered(messageId) {
    if (!settings.enabled) return;

    if (settings.showTranslateBtn) {
        setTimeout(() => addTranslateButton(messageId), 50);
    }
}

// AI 메시지 전용 처리
function onNewMessage(messageId) {
    if (!settings.enabled) return;

    if (settings.showTranslateBtn) {
        setTimeout(() => addTranslateButton(messageId), 100);
    }

    const context = getContext();
    const message = context.chat?.[messageId];

    if (message && !message.is_user && settings.autoTranslate) {
        setTimeout(() => translateMessage(messageId), 100);
    }
}

// 유저 메시지 렌더링 이벤트 (유저 자동번역 전용)
function onUserMessageRendered(messageId) {
    if (!settings.enabled) return;
    
    if (settings.autoTranslateUser) {
        const context = getContext();
        const message = context.chat?.[messageId];
        // 유저가 보낸 메시지가 맞는지 한 번 더 확인 후 번역
        if (message && message.is_user) {
            setTimeout(() => translateMessage(messageId), 100);
        }
    }
}

// AutoPic "이미지 생성 및 저장 완료" 화면 알림(Toast) 감지기
function setupToastObserver() {
    const observer = new MutationObserver((mutations) => {
        if (!settings.enabled || !settings.autoTranslateAfterImageGen) return;

        for (const mutation of mutations) {
            for (const node of mutation.addedNodes) {
                if (node.nodeType === Node.ELEMENT_NODE) {
                    const text = node.textContent || '';
                    
                    if (text.includes('이미지 생성 및 저장 완료')) {
                        debugLog('AutoPic 완료 알림 감지됨. 번역 시도.');
                        
                        const context = getContext();
                        const chat = context.chat;
                        if (!chat || chat.length === 0) return;

                        let lastAiMesId = -1;
                        for (let i = chat.length - 1; i >= 0; i--) {
                            if (!chat[i].is_user) {
                                lastAiMesId = i;
                                break;
                            }
                        }

                        if (lastAiMesId !== -1 && !translationInProgress[lastAiMesId]) {
                            setTimeout(() => translateMessage(lastAiMesId), 1000);
                        }
                    }
                }
            }
        }
    });

    observer.observe(document.body, { childList: true, subtree: true });
}

function onChatChanged() {
    if (!settings.enabled) return;
    refreshTranslateButtons();
}

// === 초기화 ===
async function init() {
    try {
        await initDB();

        const response = await fetch(`${BASE_PATH}/index.html`);
        const html = await response.text();
        $('#extensions_settings2').append(html);

        initTabs();
        loadSettingsUI();
        applyTheme();
        bindSettingsEvents();

        // 이벤트 등록
        eventSource.on(event_types.MESSAGE_RENDERED, onMessageRendered);
        
        // AI 답변 완료 이벤트
        eventSource.on(event_types.MESSAGE_RECEIVED, onNewMessage);
        
        // 유저 메시지 전송 이벤트 (정확한 이벤트 명칭으로 수정)
        eventSource.on(event_types.USER_MESSAGE_RENDERED || 'user_message_rendered', onUserMessageRendered);
        
        eventSource.on(event_types.CHAT_CHANGED, onChatChanged);

        // AutoPic 알림 감지기 실행
        setupToastObserver();

        refreshTranslateButtons();

        if (!document.getElementById('bw-fold-marker-hide')) {
            const style = document.createElement('style');
            style.id = 'bw-fold-marker-hide';
            style.textContent = `
                .bw-fold-details > .bw-fold-summary {
                    list-style: none !important;
                    list-style-type: none !important;
                }
                .bw-fold-details > .bw-fold-summary::-webkit-details-marker {
                    display: none !important;
                }
                .bw-fold-details > .bw-fold-summary::marker {
                    display: none !important;
                    content: '' !important;
                    font-size: 0 !important;
                    color: transparent !important;
                }
            `;
            document.head.appendChild(style);
        }

        console.log(`[LLM번역기+] v${VERSION} 로드 완료 (수정판)`);

    } catch (error) {
        console.error('[LLM번역기+] 초기화 실패', error);
    }
}

jQuery(async () => {
    await init();
});

window.LLMTranslatorPlus = {
    translateMessage,
    getSettings: () => settings,
};