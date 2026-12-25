'use strict';

/**
 * Curated safe topic circles (ephemeral group rooms) and icebreaker prompts.
 * Zero persistence: room messages live briefly in a bounded ring buffer in RAM.
 */
const TOPIC_CIRCLES = [
  {
    id: 'circle-lounge',
    name: 'Quiet Lounge',
    description: 'Low-pressure, kind conversation for winding down.',
    category: 'General',
    icon: 'coffee',
    maxMembers: 60,
  },
  {
    id: 'circle-late-night',
    name: 'Late Night Thoughts',
    description: 'Honest reflections, curiosity, and calm company.',
    category: 'Reflective',
    icon: 'moon',
    maxMembers: 50,
  },
  {
    id: 'circle-tech',
    name: 'Builders & Tech',
    description: 'Coding, side projects, gadgets, and design.',
    category: 'Focus',
    icon: 'code',
    maxMembers: 50,
  },
  {
    id: 'circle-creative',
    name: 'Creative Corner',
    description: 'Music, art, writing, films, and fresh ideas.',
    category: 'Culture',
    icon: 'palette',
    maxMembers: 50,
  },
  {
    id: 'circle-study',
    name: 'Study Sprint',
    description: 'Check in, set a tiny goal, and stay accountable.',
    category: 'Focus',
    icon: 'book',
    maxMembers: 40,
  },
  {
    id: 'circle-advice',
    name: 'Kind Perspective',
    description: 'Share a dilemma and hear thoughtful viewpoints.',
    category: 'Support',
    icon: 'compass',
    maxMembers: 40,
  },
];

const SUGGESTED_TAGS = [
  'music',
  'tech',
  'books',
  'movies',
  'gaming',
  'travel',
  'study',
  'art',
  'fitness',
  'philosophy',
  'vent',
  'advice',
  'late-night',
  'coding',
  'cooking',
  'photography',
];

const ICEBREAKERS = {
  deep: [
    'What is a small habit that quietly improved your life this year?',
    'What belief did you change your mind about recently?',
    'If you could replay one ordinary day just to enjoy it again, what kind of day would it be?',
    'What makes you feel genuinely listened to?',
    'What is something you are currently learning to let go of?',
  ],
  fun: [
    'What is an oddly specific hill you are willing to die on?',
    'If you had a warning label for friends, what would it say?',
    'What is the most underrated snack combination?',
    'Which fictional world would be the most peaceful place to vacation?',
    'What song always resets your mood in under 30 seconds?',
  ],
  wyr: [
    'Would you rather always know the weather a week ahead or always find the shortest line?',
    'Would you rather have a quiet cabin in the mountains or a cozy apartment near the ocean?',
    'Would you rather master every instrument or speak every language fluently?',
    'Would you rather never lose your keys or never spill anything again?',
  ],
  reflective: [
    'What took way more energy than expected today?',
    'What are you looking forward to, even if it is something tiny?',
    'If today had a soundtrack genre, what would it be?',
    'What advice would you give yourself from two years ago?',
  ],
  creative: [
    'Pitch a movie plot in one sentence using only everyday objects.',
    'Invent a brand-new holiday and describe how people celebrate it.',
    'If your current mood were a room, what would the lighting and music be like?',
  ],
};

module.exports = {
  TOPIC_CIRCLES,
  SUGGESTED_TAGS,
  ICEBREAKERS,
};
