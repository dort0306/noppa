-- Match the renderer's second audio track and seek on the synthetic clips.
local jumped = false
local captured = false
mp.add_periodic_timer(0.05, function()
  local time = mp.get_property_number("time-pos", 0)
  if time >= 1.5 and not jumped then
    jumped = true
    mp.set_property_number("aid", 2)
    -- mpv 0.34 loops on OBU errors after seeking this AV1 fixture.
    -- Keep its linear screenshot separate from the seek acceptance result.
    if mp.get_property("filename") ~= "av1.mkv" then
      mp.commandv("seek", 8, "absolute+exact")
    end
  elseif time >= 10 and not captured then
    captured = true
    mp.commandv("screenshot", "subtitles")
    print("reference", time, mp.get_property("hwdec-current"), mp.get_property("aid"), mp.get_property("sid"))
  end
end)
