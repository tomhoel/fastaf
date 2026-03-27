import asyncio
import random
import time
from dataclasses import dataclass, field

from playwright.async_api import async_playwright

from config import Config


@dataclass
class BotStats:
    words_typed: int = 0
    start_time: float = 0.0
    running: bool = False

    @property
    def elapsed_minutes(self) -> float:
        return (time.time() - self.start_time) / 60

    @property
    def actual_wpm(self) -> float:
        elapsed = self.elapsed_minutes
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
                f"http://localhost:{self.config.chrome_port}"
            )

            # Search all contexts/pages for a 10fastfingers tab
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
                # Navigate first available page to the test URL
                all_pages = []
                for context in self._browser.contexts:
                    all_pages.extend(context.pages)

                if all_pages:
                    self._page = all_pages[0]
                else:
                    # Create a new context and page if none exist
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

    def _keystroke_delay(
        self,
        base_ms: float,
        is_word_boundary: bool = False,
        word_length: int = 0,
        char_index: int = 0,
    ) -> float:
        delay = base_ms + random.gauss(0, base_ms * self.config.variance)

        # Long word hesitation at the start of a long word
        if char_index == 0 and word_length > self.config.long_word_threshold:
            delay += random.uniform(50, 150)

        # Burst typing: 5% chance to type faster
        if random.random() < 0.05:
            delay *= 0.7

        # Inter-word pause
        if is_word_boundary:
            delay += base_ms * 0.5 + random.gauss(0, 30)

        # Clamp delay to realistic range
        delay = max(base_ms * 0.4, min(delay, base_ms * 2.5))
        return delay

    async def _type_word(self, word: str, base_ms: float):
        for i, char in enumerate(word):
            if self._stop_requested:
                return
            await self._page.keyboard.type(char, delay=0)
            char_delay = self._keystroke_delay(
                base_ms,
                is_word_boundary=False,
                word_length=len(word),
                char_index=i,
            )
            await asyncio.sleep(char_delay / 1000)

        # Press Space with word-boundary delay
        if self._stop_requested:
            return
        space_delay = self._keystroke_delay(
            base_ms,
            is_word_boundary=True,
            word_length=len(word),
            char_index=len(word),
        )
        await asyncio.sleep(space_delay / 1000)
        await self._page.keyboard.press("Space")

        self.stats.words_typed += 1

    async def _get_words(self) -> list:
        try:
            words = await self._page.eval_on_selector_all(
                "#row1 span",
                "elements => elements.map(el => el.textContent)",
            )
            return words
        except Exception:
            return []

    async def _get_current_word_index(self) -> int:
        try:
            index = await self._page.evaluate(
                """() => {
                    const spans = document.querySelectorAll('#row1 span');
                    for (let i = 0; i < spans.length; i++) {
                        if (spans[i].classList.contains('highlight')) {
                            return i;
                        }
                    }
                    return 0;
                }"""
            )
            return index
        except Exception:
            return 0

    async def _get_time_left(self) -> str:
        try:
            text = await self._page.eval_on_selector(
                "#timer", "el => el.textContent"
            )
            return text
        except Exception:
            return "\u2014"

    async def run(self, stats_callback=None):
        self.stats = BotStats()
        self.stats.running = True
        self.stats.start_time = time.time()
        self._stop_requested = False

        # base_ms: time per character assuming 5 chars/word
        base_ms = 60000 / (self.config.target_wpm * 5)

        await self._dismiss_popups()

        # Focus the input field to start the test
        try:
            await self._page.click("#inputfield")
        except Exception as e:
            self.log(f"Could not focus input field: {e}", "error")

        self.log(f"Starting typing at target {self.config.target_wpm} WPM")

        while not self._stop_requested:
            words = await self._get_words()
            if not words:
                self.log("No words found, stopping.")
                break

            current_index = await self._get_current_word_index()
            time_left = await self._get_time_left()

            if time_left == "0:00":
                self.log("Test ended (timer reached 0:00).", "success")
                break

            if current_index >= len(words):
                self.log("Word index out of range, stopping.", "warning")
                break

            word = words[current_index]
            if not word:
                break

            await self._type_word(word, base_ms)

            if stats_callback is not None:
                time_left = await self._get_time_left()
                stats_callback(
                    wpm=round(self.stats.actual_wpm, 1),
                    words=self.stats.words_typed,
                    timeLeft=time_left,
                )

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
