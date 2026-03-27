from dataclasses import dataclass

@dataclass
class Config:
    target_wpm: int = 80
    chrome_port: int = 9222
    server_port: int = 8080
    test_url: str = "https://10fastfingers.com/typing-test/norwegian"
    variance: float = 0.15
    long_word_threshold: int = 7
