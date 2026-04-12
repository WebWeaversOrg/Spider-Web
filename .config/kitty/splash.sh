#!/usr/bin/env bash
# spider.Web splash screen — ASCII spider + system specs

RED='\033[0;31m'
DIM='\033[2m'
CYAN='\033[0;36m'
GREEN='\033[0;32m'
YELLOW='\033[0;33m'
PURPLE='\033[0;35m'
WHITE='\033[1;37m'
NC='\033[0m'

# System info
CPU=$(grep -m1 "model name" /proc/cpuinfo | cut -d: -f2 | xargs)
GPU=$(lspci 2>/dev/null | grep -i vga | cut -d: -f3 | xargs | head -c 40)
RAM_TOTAL=$(free -h | awk '/Mem:/{print $2}')
RAM_USED=$(free -h | awk '/Mem:/{print $3}')
UPTIME=$(uptime -p 2>/dev/null | sed 's/up //')
KERNEL=$(uname -r | cut -d- -f1)
OS=$(cat /etc/os-release 2>/dev/null | grep PRETTY_NAME | cut -d'"' -f2 | head -c 20)
OLLAMA_MODELS=$(curl -s http://localhost:11434/api/tags 2>/dev/null | python3 -c "import sys,json; print(len(json.load(sys.stdin).get('models',[])))" 2>/dev/null || echo "?")
SPIDER_STATUS=$(curl -s http://localhost:8420/health 2>/dev/null | python3 -c "import sys,json; print(json.load(sys.stdin).get('status','offline'))" 2>/dev/null || echo "offline")

echo -e ""
echo -e "${RED}        ╲     ╱${NC}         ${WHITE}${OS}${NC} ${DIM}${KERNEL}${NC}"
echo -e "${RED}         ╲   ╱${NC}          ${CYAN}CPU${NC}  ${CPU}"
echo -e "${RED}    ╲     ╲ ╱     ╱${NC}     ${CYAN}GPU${NC}  ${GPU}"
echo -e "${RED}     ╲   ╱${WHITE}●${RED}╲   ╱${NC}      ${CYAN}RAM${NC}  ${RAM_USED} / ${RAM_TOTAL}"
echo -e "${RED}      ╲╱${WHITE}●${NC} ${WHITE}●${RED}╲╱${NC}       ${CYAN}UP${NC}   ${UPTIME}"
echo -e "${RED}      ╱╲${WHITE}●${NC} ${WHITE}●${RED}╱╲${NC}       ${YELLOW}LLM${NC}  ${OLLAMA_MODELS} models loaded"
echo -e "${RED}     ╱   ╲${WHITE}●${RED}╱   ╲${NC}      ${GREEN}WEB${NC}  spider.Web ${SPIDER_STATUS}"
echo -e "${RED}    ╱     ╱ ╲     ╲${NC}"
echo -e "${RED}         ╱   ╲${NC}          ${DIM}spider.Web // スパイダーウェブ${NC}"
echo -e "${RED}        ╱     ╲${NC}"
echo -e ""
