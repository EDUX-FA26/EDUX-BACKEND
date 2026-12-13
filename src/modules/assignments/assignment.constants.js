const DEFAULT_RUBRIC_CONFIGS = [
  {
    criterion_key: 'DECOMPOSITION',
    criterion_name: 'Decomposition',
    is_enabled: true,
    weight_percent: 20,
    display_order: 1,
  },
  {
    criterion_key: 'PATTERN_RECOGNITION',
    criterion_name: 'Pattern Recognition',
    is_enabled: true,
    weight_percent: 20,
    display_order: 2,
  },
  {
    criterion_key: 'ABSTRACTION',
    criterion_name: 'Abstraction',
    is_enabled: true,
    weight_percent: 25,
    display_order: 3,
  },
  {
    criterion_key: 'ALGORITHMIC_THINKING',
    criterion_name: 'Algorithmic Thinking',
    is_enabled: true,
    weight_percent: 25,
    display_order: 4,
  },
  {
    criterion_key: 'REFLECTION',
    criterion_name: 'Reflection',
    is_enabled: true,
    weight_percent: 10,
    display_order: 5,
  },
];

module.exports = {
  DEFAULT_RUBRIC_CONFIGS,
};

