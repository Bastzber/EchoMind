import sys
sys.path.insert(0, r"E:\音效库管理软件\EchoMind\EchoMind-main\\backend")
import config
from api.routers import _deps

config.CURRENT_PROJECT_ID = "829f99ad-test"
print("no arg ->", _deps.project_dep())
print("explicit ->", _deps.project_dep("abc"))
old = config.CURRENT_PROJECT_ID
config.CURRENT_PROJECT_ID = None
print("none ->", _deps.project_dep())
config.CURRENT_PROJECT_ID = old
