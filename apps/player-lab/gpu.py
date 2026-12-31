# Use English PDH names on localized Windows. Only count decoder engines
# owned by this benchmark's process tree. Missing counters are not zero.
import ctypes as c
import re


class Value(c.Structure):
    _fields_ = [('status',c.c_uint32),('value',c.c_double)]


class Item(c.Structure):
    _fields_ = [('name',c.c_wchar_p),('data',Value)]


class GPU:
    def __init__(self):
        self.pdh = c.WinDLL('pdh')
        self.query, self.counter = c.c_void_p(), c.c_void_p()
        self.peak = None
        self.ok = not self.pdh.PdhOpenQueryW(None,0,c.byref(self.query))
        if self.ok:
            self.ok = not self.pdh.PdhAddEnglishCounterW(self.query,
                r'\GPU Engine(*)\Utilization Percentage',0,c.byref(self.counter))

    def sample(self,pids):
        if not self.ok or self.pdh.PdhCollectQueryData(self.query):
            return
        size,count = c.c_uint32(),c.c_uint32()
        read = self.pdh.PdhGetFormattedCounterArrayW
        read(self.counter,0x200,c.byref(size),c.byref(count),None)
        if not size.value:
            return
        buf = c.create_string_buffer(size.value)
        if read(self.counter,0x200,c.byref(size),c.byref(count),buf):
            return
        for entry in c.cast(buf,c.POINTER(Item*count.value)).contents:
            match = re.match(r'pid_(\d+)_.*engtype_VideoDecode',entry.name or '',re.I)
            if match and int(match[1]) in pids and entry.data.status in (0,1):
                self.peak = max(self.peak or 0,round(entry.data.value,2))

    def close(self):
        if self.query:
            self.pdh.PdhCloseQuery(self.query)
