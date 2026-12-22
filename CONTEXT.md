# Domain glossary

## Schedule

A Job's cadence and timing rules: interval, daily, weekly, cron (a 5-field cron expression), or once (a single absolute timestamp). The Schedule module owns construction, validation, normalization for Backend adapters, and next-fire calculation. Backend-specific rendering and constraints remain in each Backend adapter.
