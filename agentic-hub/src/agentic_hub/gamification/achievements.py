"""Achievement system — badge definitions, unlock checks."""
from __future__ import annotations

import logging
from dataclasses import dataclass

from sqlalchemy import select, func
from sqlalchemy.ext.asyncio import AsyncSession

from agentic_hub.models.gamification import Achievement, XPEvent, Streak

logger = logging.getLogger(__name__)


@dataclass
class AchievementDef:
    key: str
    name: str
    description: str
    icon: str  # Emoji for CLI, replaced with proper icons in web UI


# All achievement definitions
ACHIEVEMENTS: dict[str, AchievementDef] = {
    # First actions
    "first_chat": AchievementDef("first_chat", "First Contact", "Send your first message", "💬"),
    "first_code": AchievementDef("first_code", "Hello World", "Generate your first code with Code Team", "💻"),
    "first_research": AchievementDef("first_research", "Knowledge Seeker", "Complete your first research query", "🔍"),
    "first_automation": AchievementDef("first_automation", "Automaton", "Run your first automation task", "⚙️"),
    "all_agents": AchievementDef("all_agents", "Web Complete", "Use all 4 agents at least once", "🕸️"),

    # Streaks
    "streak_3": AchievementDef("streak_3", "Getting Sticky", "3-day usage streak", "🔥"),
    "streak_7": AchievementDef("streak_7", "Weekly Web", "7-day usage streak", "🕷️"),
    "streak_30": AchievementDef("streak_30", "Month of Silk", "30-day usage streak", "👑"),

    # Levels
    "level_5": AchievementDef("level_5", "Thread Spinner", "Reach level 5", "🧵"),
    "level_10": AchievementDef("level_10", "Web Weaver", "Reach level 10", "🕸️"),
    "level_25": AchievementDef("level_25", "Silk Master", "Reach level 25", "✨"),
    "level_50": AchievementDef("level_50", "Arachnid Lord", "Reach level 50", "🏆"),

    # Privacy
    "privacy_champion": AchievementDef("privacy_champion", "Privacy Champion", "100 local-only interactions", "🔒"),
    "local_500": AchievementDef("local_500", "Off the Grid", "500 local-only interactions", "🛡️"),

    # Volume
    "messages_100": AchievementDef("messages_100", "Conversationalist", "Send 100 messages", "📝"),
    "messages_1000": AchievementDef("messages_1000", "Chatterbox", "Send 1000 messages", "📚"),

    # Time
    "night_owl": AchievementDef("night_owl", "Night Owl", "Use the system after midnight", "🦉"),
    "early_bird": AchievementDef("early_bird", "Early Bird", "Use the system before 6 AM", "🐦"),

    # === SET A: Operational / Productivity ===
    # Throughput
    "tasks_100": AchievementDef("tasks_100", "System Adopted", "Complete 100 tasks", "🏗️"),
    "tasks_1000": AchievementDef("tasks_1000", "Power User", "Complete 1,000 tasks", "💪"),
    "batch_commander": AchievementDef("batch_commander", "Batch Commander", "Complete a council session (all spiders debate)", "🎖️"),

    # Reliability
    "zero_failure_25": AchievementDef("zero_failure_25", "Zero Failure Run", "25 consecutive tasks with no errors", "✨"),
    "self_healing": AchievementDef("self_healing", "Self-Healing", "Validation gate retry succeeds (R1 reject → revise → approve)", "🩹"),
    "retry_architect": AchievementDef("retry_architect", "Retry Architect", "R1 rejects, agent revises, R1 approves", "🔄"),

    # Automation
    "hands_free": AchievementDef("hands_free", "Hands-Free Operator", "Idle daemon completes a research cycle without user", "🤖"),
    "cron_overlord": AchievementDef("cron_overlord", "Cron Overlord", "Market daemon running for 24+ hours straight", "⏰"),
    "full_autopilot": AchievementDef("full_autopilot", "Full Autopilot", "/improve generates + validates + executes code without input", "✈️"),

    # Debugging
    "first_fix": AchievementDef("first_fix", "First Fix", "Resolve an agent failure (command error → re-run succeeds)", "🩹"),

    # Money Maker
    "money_first": AchievementDef("money_first", "First Trade", "Log your first trade via Money Maker", "💰"),

    # Speed
    "sub_second": AchievementDef("sub_second", "Sub-Second Thinker", "Task completes in under 1 second", "⚡"),
}


class AchievementChecker:
    """Checks and unlocks achievements after each interaction."""

    async def check_and_unlock(
        self,
        session: AsyncSession,
        agent: str,
        source: str,
        total_xp: int,
        level: int,
        current_streak: int,
        hour: int,
        user_id: int = 1,
    ) -> list[AchievementDef]:
        """Check all achievement conditions, unlock any new ones. Returns newly unlocked."""
        # Get already-unlocked achievements
        result = await session.execute(
            select(Achievement.achievement_key).where(Achievement.user_id == user_id)
        )
        unlocked = {row[0] for row in result.all()}

        newly_unlocked = []

        # Check each achievement
        checks = [
            ("first_chat", agent in ("oracle", "scholar", "automator", "code_team")),
            ("first_code", agent == "code_team"),
            ("first_research", agent == "scholar"),
            ("first_automation", agent == "automator"),
            ("streak_3", current_streak >= 3),
            ("streak_7", current_streak >= 7),
            ("streak_30", current_streak >= 30),
            ("level_5", level >= 5),
            ("level_10", level >= 10),
            ("level_25", level >= 25),
            ("level_50", level >= 50),
            ("night_owl", 0 <= hour < 4),
            ("early_bird", 4 <= hour < 6),
        ]

        for key, condition in checks:
            if key not in unlocked and condition:
                achievement = Achievement(user_id=user_id, achievement_key=key)
                session.add(achievement)
                newly_unlocked.append(ACHIEVEMENTS[key])
                logger.info(f"Achievement unlocked: {key}")

        # Check all_agents (need at least one event for each agent type)
        if "all_agents" not in unlocked:
            agent_types = await session.execute(
                select(func.count(func.distinct(XPEvent.agent)))
                .where(XPEvent.user_id == user_id)
                .where(XPEvent.agent.in_(["oracle", "scholar", "automator", "code_team"]))
            )
            if agent_types.scalar() >= 4:
                session.add(Achievement(user_id=user_id, achievement_key="all_agents"))
                newly_unlocked.append(ACHIEVEMENTS["all_agents"])

        # Check privacy_champion and local_500
        if "privacy_champion" not in unlocked or "local_500" not in unlocked:
            local_count_result = await session.execute(
                select(func.count(XPEvent.id))
                .where(XPEvent.user_id == user_id)
                .where(XPEvent.source == "local")
            )
            local_count = local_count_result.scalar()
            if "privacy_champion" not in unlocked and local_count >= 100:
                session.add(Achievement(user_id=user_id, achievement_key="privacy_champion"))
                newly_unlocked.append(ACHIEVEMENTS["privacy_champion"])
            if "local_500" not in unlocked and local_count >= 500:
                session.add(Achievement(user_id=user_id, achievement_key="local_500"))
                newly_unlocked.append(ACHIEVEMENTS["local_500"])

        # Check message volume
        if "messages_100" not in unlocked or "messages_1000" not in unlocked or "tasks_100" not in unlocked or "tasks_1000" not in unlocked:
            msg_count_result = await session.execute(
                select(func.count(XPEvent.id)).where(XPEvent.user_id == user_id)
            )
            msg_count = msg_count_result.scalar()
            if "messages_100" not in unlocked and msg_count >= 100:
                session.add(Achievement(user_id=user_id, achievement_key="messages_100"))
                newly_unlocked.append(ACHIEVEMENTS["messages_100"])
            if "messages_1000" not in unlocked and msg_count >= 1000:
                session.add(Achievement(user_id=user_id, achievement_key="messages_1000"))
                newly_unlocked.append(ACHIEVEMENTS["messages_1000"])
            if "tasks_100" not in unlocked and msg_count >= 100:
                session.add(Achievement(user_id=user_id, achievement_key="tasks_100"))
                newly_unlocked.append(ACHIEVEMENTS["tasks_100"])
            if "tasks_1000" not in unlocked and msg_count >= 1000:
                session.add(Achievement(user_id=user_id, achievement_key="tasks_1000"))
                newly_unlocked.append(ACHIEVEMENTS["tasks_1000"])

        # Batch commander — council usage
        if "batch_commander" not in unlocked and source == "council":
            session.add(Achievement(user_id=user_id, achievement_key="batch_commander"))
            newly_unlocked.append(ACHIEVEMENTS["batch_commander"])

        # Money Maker — first trade
        if "money_first" not in unlocked and agent == "money_maker":
            try:
                from agentic_hub.core.portfolio import load_portfolio
                p = load_portfolio()
                if p.get("stats", {}).get("trades_count", 0) > 0:
                    session.add(Achievement(user_id=user_id, achievement_key="money_first"))
                    newly_unlocked.append(ACHIEVEMENTS["money_first"])
            except Exception:
                pass

        return newly_unlocked

    async def get_all_achievements(
        self, session: AsyncSession, user_id: int = 1
    ) -> list[dict]:
        """Get all achievements with unlock status."""
        result = await session.execute(
            select(Achievement.achievement_key, Achievement.unlocked_at)
            .where(Achievement.user_id == user_id)
        )
        unlocked = {row[0]: row[1] for row in result.all()}

        return [
            {
                "key": defn.key,
                "name": defn.name,
                "description": defn.description,
                "icon": defn.icon,
                "unlocked": defn.key in unlocked,
                "unlocked_at": str(unlocked[defn.key]) if defn.key in unlocked else None,
            }
            for defn in ACHIEVEMENTS.values()
        ]
