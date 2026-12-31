-- Require the playback clock to advance after an exact seek on native mpv.
local target = tonumber(os.getenv("NOPPA_TARGET_MS")) / 1000
local start = nil
local delay = nil
mp.add_periodic_timer(0.05, function()
  local t = mp.get_property_number("time-pos", 0)
  if not start and t >= 1 then
    start = mp.get_time()
    mp.commandv("seek", target, "absolute+exact")
  elseif start and t >= target and not delay then
    delay = math.floor((mp.get_time()-start)*1000)
  elseif delay and t >= target+2 then
    print("PASS native", delay, mp.get_property_number("frame-drop-count",0))
    mp.commandv("quit")
  end
end)
