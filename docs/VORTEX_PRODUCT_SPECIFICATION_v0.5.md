# Product Specification (v0.2, interview completed 2026-12-13)

## Product
Slimane's daily-life assistant: PWA with equal weight on a "My Day" dashboard and chat. Free only.
Devices: Android phone, Windows desktop and laptop.

## Behaviour
- Autonomy: acts on its own EXCEPT deleting, publishing and messaging others (approval required). Sharing a file counts as messaging. Every autonomous change is logged and undoable.
- Personality: strict; holds him to his commitments. Direct about missed tasks, never insulting.
- Language: same as the user's message.
- Proactive: also raises delays and schedule conflicts.
- Voice: sends voice messages he can answer by voice; ready-made natural voices (ElevenLabs style), not his own.
- Internet search: required.

## Goals and focus (added v0.5)
- Goal tree: yearly > monthly > weekly > daily. Every task can link to a goal; progress is computed by code.
- "My Day" shows at most 3 priorities; the rest stay hidden until they are done or he asks.
- Weekly review every Sunday (planned vs done, progress per goal, what slipped), strict tone. Short monthly and yearly reviews.
- Notification budget: daily maximum, quiet hours, batched into a few fixed times. Briefing stays short.
- Quick capture: one line, sorted later in one nightly batch; nothing is lost, nothing interrupts.
- Overload check: warns when the day holds more than the available hours and proposes what to move.
- Habit streaks linked to goals (training, study).
- Rule: code computes (progress, conflicts, timing, streaks); the free model only words the result or breaks a big goal into smaller ones, and he approves the result.

## Memory
It proposes, he approves; nothing is stored without permission. Sensitive information is never sent to free model providers.

## Morning briefing
Time set per weekday, editable any time (example: Sunday and Monday 09:00, other days 07:00; default 06:00). He chooses and changes its sections.

## Integrations
First: Google Drive and Life Tracker / Target (separate Firebase project; read, then add/edit tasks and similar items). Later: publishing to Instagram, YouTube, Facebook. Telegram: optional; the PWA is the main interface. Notifications on phone and PC.

## One-year ambitions
Study/exam planner, content assistant, training follow-up, weekly review, multi-step tasks, long-range planner.

## Out of scope
PC control, autonomous browsing, paid models.

## Scenarios
1. Weekday briefing notification with the sections he chose.
2. "You missed training twice this week. Move it to Saturday 10:00?" and it applies the change with undo.
3. "Exam on 20 January" -> event plus revision blocks.
4. Sunday review: "You completed 4 of 7 planned tasks; the English goal is behind by 2 sessions. Plan next week?"
5. A yearly goal "Pass the exam" is broken into monthly and weekly goals by the model; he edits and approves; daily tasks then link to them.
