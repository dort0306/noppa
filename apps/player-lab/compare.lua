-- Read actual paused video PTS. libass animations must be compared at that PTS.
local points = require("mp.utils").parse_json(os.getenv("NOPPA_POINTS"))
local index = 1
local pending = false
local function seek()
  local point = points[index]
  if mp.get_property_number("sid") ~= point[1]+1 then mp.set_property_number("sid", point[1]+1) end
  mp.commandv("seek", point[2]/1000, "absolute+exact")
  pending = true
end
mp.register_event("file-loaded", function() mp.add_timeout(0.5,seek) end)
mp.register_event("playback-restart", function()
  if not pending then return end
  pending = false
  mp.add_timeout(0.25, function()
    local pts = mp.get_property_number("time-pos")
    local filename = os.getenv("NOPPA_CAPTURE_DIR").."/native-"..(index-1)..".png"
    mp.commandv("screenshot-to-file", filename, "subtitles")
    mp.commandv("screenshot-to-file", os.getenv("NOPPA_CAPTURE_DIR").."/base-"..(index-1)..".png", "video")
    print("PTS", index, math.floor(pts*1000+0.5), mp.get_property_number("sid"))
    index = index+1
    if points[index] then seek() else mp.commandv("quit") end
  end)
end)


