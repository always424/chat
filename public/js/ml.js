/**
 * VeilChat Local ML Analyzer (`public/js/ml.js`)
 *
 * A lightweight, fast, privacy-preserving classical ML pipeline that runs
 * 100% inside the browser (no external APIs, no raw chat text ever leaves
 * the device, no raw chat logs stored).
 *
 * Features:
 * - 8-dimensional Naive-Bayes-style topic & conversation style classifier
 * - Lexicon + negation-aware sentiment scorer (valence in [-1, 1])
 * - Conversation dynamics tracker (question ratio, length, warmth, pace)
 * - Term-frequency keyword extractor (stopword-filtered)
 * - Online Exponential Moving Average (EMA) profile learner across chats
 * - Supervised online feedback update (thumbs up/down nudges target vector)
 * - Exports ONLY a compact 8-float anonymous L2-normalized vector for matching
 */

const STORAGE_KEY = 'veilchat_ml_v1';

export const DIMENSIONS = [
  { id: 'tech', label: 'Tech & Logic', suggestedTag: 'tech', emoji: '💻' },
  { id: 'creative', label: 'Creative & Arts', suggestedTag: 'art', emoji: '🎨' },
  { id: 'deep', label: 'Deep & Reflective', suggestedTag: 'philosophy', emoji: '🌙' },
  { id: 'humor', label: 'Humor & Playful', suggestedTag: 'gaming', emoji: '😄' },
  { id: 'support', label: 'Support & Empathy', suggestedTag: 'advice', emoji: '🤝' },
  { id: 'casual', label: 'Daily & Casual', suggestedTag: 'travel', emoji: '☕' },
  { id: 'study', label: 'Study & Focus', suggestedTag: 'study', emoji: '📚' },
  { id: 'curious', label: 'Curious & Open', suggestedTag: 'books', emoji: '🧭' },
];

const TOPIC_LEXICON = {
  tech: [
    'code', 'coding', 'programming', 'python', 'javascript', 'node', 'api', 'server',
    'linux', 'ai', 'ml', 'data', 'app', 'web', 'build', 'debug', 'bug', 'algorithm',
    'database', 'cloud', 'github', 'software', 'hardware', 'phone', 'laptop', 'tech',
    'game', 'dev', 'design', 'model', 'security', 'crypto', 'network', 'frontend', 'backend',
  ],
  creative: [
    'music', 'song', 'album', 'guitar', 'piano', 'art', 'draw', 'sketch', 'paint',
    'movie', 'film', 'cinema', 'novel', 'poem', 'poetry', 'story', 'write', 'writing',
    'photo', 'camera', 'color', 'anime', 'show', 'series', 'concert', 'aesthetic',
    'create', 'creative', 'fiction', 'studio', 'beat', 'sound', 'fashion', 'craft',
  ],
  deep: [
    'life', 'meaning', 'mind', 'thought', 'thoughts', 'future', 'past', 'change',
    'belief', 'truth', 'world', 'human', 'people', 'purpose', 'dream', 'dreams',
    'philosophy', 'perspective', 'grow', 'growth', 'memory', 'remember', 'alone',
    'quiet', 'night', 'honest', 'wonder', 'realize', 'habit', 'fear', 'value', 'values',
  ],
  humor: [
    'haha', 'hahaha', 'lol', 'lmao', 'funny', 'joke', 'meme', 'memes', 'wild', 'crazy',
    'weird', 'silly', 'goofy', 'hilarious', 'roast', 'game', 'gaming', 'play', 'fun',
    'chill', 'snack', 'pizza', 'cat', 'dog', 'bro', 'dude', 'plot', 'chaotic', 'vibe',
  ],
  support: [
    'feel', 'feeling', 'stressed', 'stress', 'tired', 'anxious', 'anxiety', 'sad',
    'hard', 'rough', 'tough', 'listen', 'listening', 'help', 'advice', 'care', 'kind',
    'sorry', 'hope', 'better', 'breathe', 'calm', 'vent', 'overwhelmed', 'proud',
    'understand', 'support', 'safe', 'okay', 'worry', 'worried', 'comfort', 'thank',
  ],
  casual: [
    'today', 'morning', 'evening', 'weekend', 'coffee', 'tea', 'food', 'cook', 'cooking',
    'walk', 'weather', 'rain', 'travel', 'city', 'trip', 'work', 'job', 'friend', 'friends',
    'home', 'sleep', 'nap', 'gym', 'workout', 'run', 'fitness', 'dinner', 'lunch', 'hobby',
  ],
  study: [
    'study', 'studying', 'exam', 'exams', 'test', 'class', 'school', 'college', 'uni',
    'university', 'math', 'science', 'physics', 'biology', 'history', 'notes', 'essay',
    'thesis', 'homework', 'focus', 'sprint', 'pomodoro', 'read', 'reading', 'learn',
    'learning', 'research', 'deadline', 'project', 'course', 'lecture', 'degree', 'grade',
  ],
  curious: [
    'why', 'how', 'what', 'which', 'where', 'would', 'ever', 'think', 'opinion',
    'favorite', 'favourite', 'recommend', 'recommendation', 'book', 'books', 'podcast',
    'curious', 'interesting', 'story', 'discover', 'explore', 'tell', 'explain', 'idea',
    'wonder', 'actually', 'question', 'compare', 'prefer', 'rather', 'notice', 'surprise',
  ],
};

// Build fast inverted word -> dimension index
const WORD_TO_DIMS = new Map();
DIMENSIONS.forEach((dim, idx) => {
  const words = TOPIC_LEXICON[dim.id] || [];
  for (const w of words) {
    if (!WORD_TO_DIMS.has(w)) WORD_TO_DIMS.set(w, []);
    WORD_TO_DIMS.get(w).push(idx);
  }
});

const POSITIVE_WORDS = new Set([
  'good', 'great', 'nice', 'happy', 'love', 'awesome', 'cool', 'fun', 'calm', 'kind',
  'glad', 'proud', 'peaceful', 'sweet', 'warm', 'hope', 'hopeful', 'excited', 'enjoy',
  'funny', 'laugh', 'smile', 'better', 'best', 'thank', 'thanks', 'appreciate', 'amazing',
  'wonderful', 'interesting', 'helpful', 'creative', 'bright', 'safe', 'chill', 'lovely',
]);

const NEGATIVE_WORDS = new Set([
  'bad', 'sad', 'hate', 'angry', 'mad', 'tired', 'exhausted', 'stress', 'stressed',
  'anxious', 'anxiety', 'hurt', 'lonely', 'alone', 'hard', 'tough', 'rough', 'worst',
  'awful', 'terrible', 'scared', 'afraid', 'worry', 'worried', 'upset', 'annoyed',
  'frustrated', 'boring', 'bored', 'stuck', 'lost', 'fail', 'failed', 'overwhelmed',
]);

const TENSION_WORDS = new Set([
  'hate', 'stupid', 'idiot', 'shut up', 'awful', 'worst', 'annoying', 'kill', 'loser', 'trash',
]);

const NEGATIONS = new Set(['not', "don't", "can't", "won't", 'never', 'no', "isn't", "wasn't", "aren't"]);
const INTENSIFIERS = new Set(['very', 'really', 'so', 'super', 'extremely', 'pretty', 'totally']);

const STOPWORDS = new Set([
  'the', 'and', 'for', 'that', 'this', 'with', 'you', 'your', 'are', 'was', 'were',
  'have', 'has', 'had', 'not', 'but', 'from', 'they', 'them', 'their', 'what', 'when',
  'where', 'who', 'will', 'would', 'could', 'should', 'about', 'into', 'just', 'like',
  'more', 'some', 'such', 'than', 'then', 'there', 'here', 'been', 'also', 'very',
  'can', 'all', 'any', 'one', 'two', 'out', 'get', 'got', 'its', 'our', 'how', 'why',
  'yeah', 'yes', 'yep', 'nah', 'nope', 'okay', 'well', 'thing', 'things', 'really',
  'pretty', 'much', 'even', 'still', 'too', 'now', 'only', 'going', 'been', 'being',
  'make', 'made', 'know', 'want', 'think', 'feel', 'good', 'great', 'nice', 'time',
  'dont', 'cant', 'im', 'ive', 'youre', 'thats', 'didnt', 'doesnt', 'its', 'hey', 'hello',
]);

const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu;

function tokenize(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[^a-z0-9'\s-]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2);
}

function defaultState() {
  return {
    version: 1,
    enabled: true,
    chatsAnalyzed: 0,
    messagesAnalyzed: 0,
    // Learned 8-dim style/interest EMA vector (starts slightly balanced)
    profileVector: [0.25, 0.25, 0.25, 0.25, 0.25, 0.25, 0.25, 0.25],
    // Feedback-adjusted target vector for matching
    targetVector: [0.25, 0.25, 0.25, 0.25, 0.25, 0.25, 0.25, 0.25],
    // Aggregate sentiment & dynamics (no raw messages saved)
    sentimentSum: 0,
    sentimentCount: 0,
    questionMsgs: 0,
    totalWords: 0,
    emojiCount: 0,
    tensionHits: 0,
    feedbackGood: 0,
    feedbackBad: 0,
    // Bounded local keyword frequencies (top recurring topics)
    keywords: {},
  };
}

function normalizeVec(arr) {
  const maxVal = Math.max(0.001, ...arr);
  return arr.map((v) => Math.max(0, Math.min(1, v / maxVal)));
}

function l2Normalize(arr) {
  let normSq = 0;
  for (let i = 0; i < arr.length; i++) normSq += arr[i] * arr[i];
  if (normSq < 1e-6) return arr.map(() => 0.35);
  const inv = 1 / Math.sqrt(normSq);
  return arr.map((v) => Math.round(v * inv * 1000) / 1000);
}

function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return defaultState();
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.profileVector)) {
      return defaultState();
    }
    return { ...defaultState(), ...parsed };
  } catch {
    return defaultState();
  }
}

export class LocalChatML {
  constructor() {
    this.state = loadState();
    this.lastChatVector = null;
    this.lastChatMessages = 0;
  }

  save() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this.state));
    } catch {
      // Private browsing quota fallback
    }
  }

  reset() {
    this.state = defaultState();
    this.lastChatVector = null;
    this.lastChatMessages = 0;
    try {
      localStorage.removeItem(STORAGE_KEY);
    } catch {}
  }

  setEnabled(enabled) {
    this.state.enabled = Boolean(enabled);
    this.save();
  }

  isEnabled() {
    return this.state.enabled;
  }

  /**
   * Score a single message text for topic dims, sentiment, questions, warmth.
   */
  analyzeMessage(text) {
    const raw = String(text || '');
    const tokens = tokenize(raw);
    const topicCounts = new Array(DIMENSIONS.length).fill(0);

    let sentimentScore = 0;
    let tension = 0;

    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      const prev = i > 0 ? tokens[i - 1] : '';
      const negated = NEGATIONS.has(prev);
      const boost = INTENSIFIERS.has(prev) ? 1.5 : 1.0;

      const dims = WORD_TO_DIMS.get(tok);
      if (dims) {
        for (const d of dims) topicCounts[d] += boost;
      }

      if (POSITIVE_WORDS.has(tok)) {
        sentimentScore += (negated ? -0.9 : 1.0) * boost;
      } else if (NEGATIVE_WORDS.has(tok)) {
        sentimentScore += (negated ? 0.6 : -1.0) * boost;
      }

      if (TENSION_WORDS.has(tok)) tension += 1;
    }

    // Question mark boosts curious dimension strongly
    const hasQuestion = raw.includes('?');
    if (hasQuestion) topicCounts[7] += 1.4;

    // Emoji warmth detection
    const emojis = raw.match(EMOJI_RE);
    const emojiCount = emojis ? emojis.length : 0;
    if (emojiCount > 0) {
      sentimentScore += Math.min(1.5, emojiCount * 0.35);
      topicCounts[3] += Math.min(1, emojiCount * 0.25);
    }

    const sentiment = Math.max(-1, Math.min(1, sentimentScore / Math.max(1.5, Math.sqrt(tokens.length + 1))));

    return {
      tokens,
      topicCounts,
      sentiment,
      hasQuestion,
      emojiCount,
      tension,
    };
  }

  /**
   * Analyze a completed or ongoing chat session locally and update the
   * user's EMA profile vector & aggregate statistics.
   * Only analyzes non-burned text messages.
   */
  ingestChat(messages) {
    if (!Array.isArray(messages) || messages.length === 0) return null;

    const textMsgs = messages.filter(
      (m) => m && !m.burned && (m.kind === 'text' || m.kind === 'icebreaker') && typeof m.text === 'string' && m.text.trim().length > 0
    );
    if (textMsgs.length === 0) return null;

    const chatTopicTotals = new Array(DIMENSIONS.length).fill(0);
    let chatSentiment = 0;
    let chatQuestions = 0;
    let chatWords = 0;
    let chatEmojis = 0;
    let chatTension = 0;
    const localKeywords = {};

    for (const m of textMsgs) {
      // Weight user's own style slightly higher (1.15x) than peer's words (0.85x)
      const weight = m.isSelf ? 1.15 : 0.85;
      const res = this.analyzeMessage(m.text);

      for (let i = 0; i < DIMENSIONS.length; i++) {
        chatTopicTotals[i] += res.topicCounts[i] * weight;
      }
      chatSentiment += res.sentiment;
      if (res.hasQuestion && m.isSelf) chatQuestions += 1;
      if (m.isSelf) chatWords += res.tokens.length;
      chatEmojis += res.emojiCount;
      chatTension += res.tension;

      // Track non-stopword recurring terms locally
      for (const tok of res.tokens) {
        if (tok.length >= 3 && !STOPWORDS.has(tok) && !/^\d+$/.test(tok)) {
          localKeywords[tok] = (localKeywords[tok] || 0) + 1;
        }
      }
    }

    // Smooth Laplace prior so sparse short chats don't collapse to zeros
    const smoothed = chatTopicTotals.map((v) => v + 0.15);
    const chatVec = normalizeVec(smoothed);
    this.lastChatVector = chatVec;
    this.lastChatMessages = textMsgs.length;

    // Online EMA update into persistent local model
    const lr = this.state.chatsAnalyzed < 3 ? 0.38 : 0.22;
    for (let i = 0; i < DIMENSIONS.length; i++) {
      this.state.profileVector[i] =
        this.state.profileVector[i] * (1 - lr) + chatVec[i] * lr;
      // Gently blend target vector toward observed style (feedback refines further)
      this.state.targetVector[i] =
        this.state.targetVector[i] * (1 - lr * 0.6) + chatVec[i] * (lr * 0.6);
    }

    this.state.chatsAnalyzed += 1;
    this.state.messagesAnalyzed += textMsgs.length;
    this.state.sentimentSum += chatSentiment;
    this.state.sentimentCount += textMsgs.length;
    this.state.questionMsgs += chatQuestions;
    this.state.totalWords += chatWords;
    this.state.emojiCount += chatEmojis;
    this.state.tensionHits += chatTension;

    // Merge top keywords & prune to top 60 entries to keep storage tiny
    for (const [k, v] of Object.entries(localKeywords)) {
      this.state.keywords[k] = (this.state.keywords[k] || 0) + v;
    }
    const sortedKw = Object.entries(this.state.keywords)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 60);
    this.state.keywords = Object.fromEntries(sortedKw);

    this.save();
    return {
      chatVector: chatVec,
      avgSentiment: chatSentiment / textMsgs.length,
      tension: chatTension,
    };
  }

  /**
   * Online Perceptron-like preference update from explicit user vibe rating
   * ("Good match" = +1, "Not my vibe" = -1).
   */
  applyFeedback(liked) {
    if (!this.lastChatVector) return false;
    const lr = liked ? 0.18 : 0.12;
    const sign = liked ? 1 : -1;

    for (let i = 0; i < DIMENSIONS.length; i++) {
      const diff = this.lastChatVector[i] - this.state.targetVector[i];
      this.state.targetVector[i] = Math.max(
        0.04,
        Math.min(1.0, this.state.targetVector[i] + sign * lr * (liked ? diff : (this.lastChatVector[i] - 0.35)))
      );
    }

    if (liked) this.state.feedbackGood += 1;
    else this.state.feedbackBad += 1;

    this.save();
    return true;
  }

  /**
   * Returns the compact 8-float anonymous L2-normalized vector sent ONLY during matchmaking.
   * Returns null if disabled or not enough signal yet.
   */
  getMatchVector() {
    if (!this.state.enabled || this.state.messagesAnalyzed < 2) return null;
    // Blend observed profile with feedback-tuned target
    const blended = this.state.profileVector.map(
      (p, i) => p * 0.45 + this.state.targetVector[i] * 0.55
    );
    return l2Normalize(blended);
  }

  /**
   * Returns rich human-readable insights strictly for the local UI modal.
   */
  getInsights() {
    const { state } = this;
    const maxP = Math.max(0.01, ...state.profileVector);
    const dims = DIMENSIONS.map((d, i) => ({
      ...d,
      score: Math.round((state.profileVector[i] / maxP) * 100),
      targetScore: Math.round(state.targetVector[i] * 100),
    })).sort((a, b) => b.score - a.score);

    const avgSent = state.sentimentCount > 0 ? state.sentimentSum / state.sentimentCount : 0;
    const sentimentLabel =
      avgSent >= 0.25 ? 'Warm & Positive'
      : avgSent >= 0.05 ? 'Balanced & Friendly'
      : avgSent <= -0.22 ? 'Reflective / Heavy'
      : 'Calm & Neutral';

    const avgWords = state.messagesAnalyzed > 0
      ? Math.round((state.totalWords / Math.max(1, Math.ceil(state.messagesAnalyzed / 2))) * 10) / 10
      : 0;
    const questionPct = state.messagesAnalyzed > 0
      ? Math.min(100, Math.round((state.questionMsgs / Math.max(1, Math.ceil(state.messagesAnalyzed / 2))) * 100))
      : 0;

    const topKw = Object.entries(state.keywords)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([word, count]) => ({ word, count }));

    // Determine friendly archetype label from top 2 ML dimensions
    const topDim = dims[0]?.id || 'casual';
    const archetypeMap = {
      tech: 'Tech Builder',
      creative: 'Creative Mind',
      deep: 'Thoughtful Philosopher',
      humor: 'Playful Conversationalist',
      support: 'Kind Listener',
      casual: 'Easygoing Chatter',
      study: 'Focused Learner',
      curious: 'Curious Explorer',
    };

    // Derive suggested match tags from ML profile + top keywords
    const suggestedTags = [];
    for (const d of dims.slice(0, 3)) {
      if (state.messagesAnalyzed >= 2) suggestedTags.push(d.suggestedTag);
    }
    for (const kw of topKw.slice(0, 3)) {
      if (kw.word.length >= 3 && !suggestedTags.includes(kw.word)) {
        suggestedTags.push(kw.word);
      }
    }

    const tensionLevel =
      state.messagesAnalyzed < 4 ? 'Learning'
      : state.tensionHits / Math.max(1, state.messagesAnalyzed) > 0.2 ? 'Elevated'
      : 'Calm';

    return {
      enabled: state.enabled,
      chatsAnalyzed: state.chatsAnalyzed,
      messagesAnalyzed: state.messagesAnalyzed,
      archetype: state.messagesAnalyzed >= 2 ? archetypeMap[topDim] : 'Learning your style…',
      sentimentLabel,
      sentimentPct: Math.round((avgSent + 1) * 50),
      avgWords,
      questionPct,
      warmthRate: state.messagesAnalyzed > 0
        ? Math.round((state.emojiCount / state.messagesAnalyzed) * 10) / 10
        : 0,
      tensionLevel,
      feedbackGood: state.feedbackGood,
      feedbackBad: state.feedbackBad,
      dimensions: dims,
      topKeywords: topKw,
      suggestedTags: suggestedTags.slice(0, 5),
      hasVector: this.getMatchVector() !== null,
    };
  }
}
