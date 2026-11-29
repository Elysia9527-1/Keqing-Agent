import asyncio
import sys

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

EXE = r"I:\Cyrene-Agent\Cyrene-Agent\vendor\qq-music-mcp\.venv\Scripts\qq-music-mcp.exe"


def text_of(result) -> str:
    parts = []
    for item in getattr(result, "content", []) or []:
        parts.append(getattr(item, "text", str(item)))
    return "\n".join(parts)


async def main():
    params = StdioServerParameters(command=EXE, args=[])
    async with stdio_client(params) as (read, write):
        async with ClientSession(read, write) as session:
            await session.initialize()
            tools = await session.list_tools()
            print("TOOLS:", [t.name for t in tools.tools])
            for name, args in [
                ("qq_music_search", {"keyword": "起风了", "limit": 3}),
                ("qq_music_cookie_status", {}),
                ("qq_music_play_by_name", {"keyword": "起风了"}),
                ("qq_music_status", {}),
                ("qq_music_lyric", {"songmid": "003hKob536i6FA"}),
            ]:
                try:
                    res = await session.call_tool(name, args)
                    body = text_of(res)
                    print(f"\n=== {name} (isError={res.isError})")
                    print(body[:800])
                except Exception as exc:  # noqa: BLE001
                    print(f"\nFAIL {name}: {type(exc).__name__}: {exc}")


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    asyncio.run(main())
