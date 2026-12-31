-- Measure playback-restart callbacks independently of the Web render counter.
local utils = require("mp.utils")
local opts = utils.parse_json(os.getenv("NOPPA_BENCH"))
local delays = {}
local index = 0
local started
local function advance()
  index = index+1
  if opts.targets[index] then
    started = mp.get_time()
    mp.commandv("seek",opts.targets[index]/1000,"absolute+exact")
    return
  end
  local before = mp.get_property_number("frame-drop-count",0)
  local pos = mp.get_property_number("time-pos")
  mp.add_timeout(opts.duration/1000,function()
    local delta = (mp.get_property_number("time-pos")-pos)*1000
    local result = {times=delays,drops=mp.get_property_number("frame-drop-count",0)-before,
      delta=math.floor(delta),hwdec=mp.get_property("hwdec-current","none")}
    print(delta>=opts.duration*0.9 and "PASS" or "FAIL",utils.format_json(result))
    mp.commandv("quit")
  end)
end
mp.register_event("playback-restart",function()
  if index==0 then
    print("FIRST")
    advance()
  elseif started then
    local t = mp.get_property_number("time-pos",-99)
    if math.abs(t-opts.targets[index]/1000)>1.5 then
      mp.commandv("quit",1)
      return
    end
    delays[index]=math.floor((mp.get_time()-started)*1000+0.5)
    started=nil
    mp.add_timeout(0.25,advance)
  end
end)
