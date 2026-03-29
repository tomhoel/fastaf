import asyncio
import random
import time
from dataclasses import dataclass

from playwright.async_api import async_playwright

from config import Config


@dataclass
class BotStats:
    words_typed: int = 0
    chars_typed: int = 0
    start_time: float = 0.0
    running: bool = False

    @property
    def elapsed_seconds(self) -> float:
        return time.time() - self.start_time

    @property
    def actual_wpm(self) -> float:
        elapsed = self.elapsed_seconds / 60
        if elapsed < 0.01:
            return 0
        return self.words_typed / elapsed


class TypingBot:
    def __init__(self, config: Config, log_callback=None):
        self.config = config
        self.log = log_callback if log_callback is not None else lambda msg, level="info": None
        self.stats = BotStats()
        self._stop_requested = False
        self._browser = None
        self._page = None

    async def connect(self) -> bool:
        try:
            self._playwright = await async_playwright().start()
            self._browser = await self._playwright.chromium.connect_over_cdp(
                f"http://127.0.0.1:{self.config.chrome_port}"
            )

            target_page = None
            for context in self._browser.contexts:
                for page in context.pages:
                    if "10fastfingers" in page.url:
                        target_page = page
                        break
                if target_page:
                    break

            if target_page:
                self._page = target_page
                self.log(f"Connected to existing 10fastfingers tab: {self._page.url}")
            else:
                all_pages = []
                for context in self._browser.contexts:
                    all_pages.extend(context.pages)

                if all_pages:
                    self._page = all_pages[0]
                else:
                    context = await self._browser.new_context()
                    self._page = await context.new_page()

                await self._page.goto(self.config.test_url)
                self.log(f"Navigated to test URL: {self.config.test_url}")

            self.log("Browser connection established successfully", "success")
            return True

        except Exception as e:
            self.log(f"Connection error: {e}", "error")
            return False

    async def _dismiss_popups(self):
        selectors = [
            "#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll",
            ".cookie-consent-accept",
            "#accept-cookie",
            "button[data-cookiebanner='accept_button']",
            "#onetrust-accept-btn-handler",
        ]
        for selector in selectors:
            try:
                await self._page.click(selector, timeout=1000)
            except Exception:
                pass

    def _keystroke_delay(self, base_ms: float, pace_ratio: float) -> float:
        """Calculate a human-like delay, scaled by pace_ratio to stay on target."""
        delay = base_ms + random.gauss(0, base_ms * self.config.variance)

        # Scale by pace ratio — if we're behind (ratio > 1), delays shrink
        delay *= pace_ratio

        # Burst typing: 8% chance to type faster
        if random.random() < 0.08:
            delay *= 0.6

        return max(delay * 0.3, min(delay, base_ms * 2.0))

    async def _type_word(self, word: str, base_ms: float, pace_ratio: float):
        """Type a word character by character with human-like timing."""
        for char in word:
            if self._stop_requested:
                return
            delay = self._keystroke_delay(base_ms, pace_ratio)
            await asyncio.sleep(delay / 1000)
            await self._page.keyboard.type(char, delay=0)
            self.stats.chars_typed += 1

        if self._stop_requested:
            return

        # Inter-word space — smaller pause, also pace-adjusted
        space_delay = base_ms * 0.3 * pace_ratio + random.gauss(0, 8)
        await asyncio.sleep(max(0.005, space_delay / 1000))
        await self._page.keyboard.press("Space")
        self.stats.words_typed += 1

    async def _read_state(self) -> tuple[list[str], int, str]:
        """Single DOM roundtrip to get words, current index, and time left."""
        try:
            result = await self._page.evaluate(
                """() => {
                    const spans = document.querySelectorAll('#row1 span');
                    const words = [];
                    let idx = 0;
                    for (let i = 0; i < spans.length; i++) {
                        words.push(spans[i].textContent);
                        if (spans[i].classList.contains('highlight')) idx = i;
                    }
                    const timer = document.getElementById('timer');
                    return { words, idx, time: timer ? timer.textContent : '—' };
                }"""
            )
            return result["words"], result["idx"], result["time"]
        except Exception:
            return [], 0, "—"

    async def run(self, stats_callback=None):
        self.stats = BotStats()
        self.stats.running = True
        self._stop_requested = False

        # Base delay per character: 5 chars per word standard
        target_cpm = self.config.target_wpm * 5
        base_ms = 60000 / target_cpm

        await self._dismiss_popups()

        try:
            await self._page.click("#inputfield")
        except Exception as e:
            self.log(f"Could not focus input field: {e}", "error")

        self.log(f"Starting typing at target {self.config.target_wpm} WPM")

        self.stats.start_time = time.time()
        stats_interval = 0
        words_batch = []
        word_idx = 0

        while not self._stop_requested:
            # Re-read DOM state periodically (not every word — expensive)
            if not words_batch or word_idx >= len(words_batch):
                words_batch, word_idx, time_left = await self._read_state()

                if not words_batch:
                    self.log("No words found, stopping.")
                    break
                if time_left == "0:00":
                    self.log("Test ended (timer reached 0:00).", "success")
                    break

            if word_idx >= len(words_batch):
                continue

            word = words_batch[word_idx]
            if not word:
                break

            # Calculate pace ratio: how much to scale delays
            # ratio < 1 = ahead of target (slow down), ratio > 1 = behind (speed up)
            elapsed = self.stats.elapsed_seconds
            if elapsed > 0.5 and self.stats.words_typed > 0:
                expected_wpm = self.config.target_wpm
                actual_wpm = self.stats.actual_wpm
                # Ratio of how fast we need to go vs how fast we are going
                if actual_wpm > 0:
                    pace_ratio = actual_wpm / expected_wpm
                else:
                    pace_ratio = 1.0
                # Clamp to prevent extreme adjustments
                pace_ratio = max(0.3, min(pace_ratio, 1.8))
            else:
                pace_ratio = 1.0

            await self._type_word(word, base_ms, pace_ratio)
            word_idx += 1

            # Broadcast stats every 3 words instead of every word
            stats_interval += 1
            if stats_callback is not None and stats_interval >= 3:
                stats_interval = 0
                _, _, time_left = await self._read_state()
                stats_callback(
                    wpm=round(self.stats.actual_wpm, 1),
                    words=self.stats.words_typed,
                    timeLeft=time_left,
                )
                if time_left == "0:00":
                    self.log("Test ended (timer reached 0:00).", "success")
                    break

        self.stats.running = False
        self.log(
            f"Finished: {self.stats.words_typed} words typed, "
            f"{round(self.stats.actual_wpm, 1)} WPM actual"
        )

    def stop(self):
        self._stop_requested = True

    async def disconnect(self):
        self._browser = None
        self._page = None
        try:
            await self._playwright.stop()
        except Exception:
            pass
