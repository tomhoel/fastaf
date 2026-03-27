import argparse
import webbrowser
import threading

from config import Config
from server import Server


def main():
    parser = argparse.ArgumentParser(description="FastAF — 10FastFingers typing bot")
    parser.add_argument("--wpm", type=int, default=80, help="Target words per minute (default: 80)")
    parser.add_argument("--port", type=int, default=8080, help="Dashboard server port (default: 8080)")
    parser.add_argument("--chrome-port", type=int, default=9222, help="Chrome CDP port (default: 9222)")
    args = parser.parse_args()

    config = Config(
        target_wpm=args.wpm,
        server_port=args.port,
        chrome_port=args.chrome_port,
    )

    print(f"FastAF — starting dashboard on http://localhost:{config.server_port}")
    print(f"Target: {config.target_wpm} WPM | Chrome CDP: localhost:{config.chrome_port}")

    # Open dashboard in default browser after a short delay
    threading.Timer(1.0, lambda: webbrowser.open(f"http://localhost:{config.server_port}")).start()

    server = Server(config)
    server.start()


if __name__ == "__main__":
    main()
