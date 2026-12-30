#include "DirectShowFilter.h"

#include <chrono>
#include <cstring>
#include <cwchar>

namespace replika::vcam {

namespace {

std::atomic<LONG> g_dll_objects{0};
HMODULE g_module = nullptr;

AM_MEDIA_TYPE* AllocMediaType() {
  auto* pmt = static_cast<AM_MEDIA_TYPE*>(::CoTaskMemAlloc(sizeof(AM_MEDIA_TYPE)));
  if (pmt) {
    std::memset(pmt, 0, sizeof(AM_MEDIA_TYPE));
  }
  return pmt;
}

void CopyMediaType(AM_MEDIA_TYPE* dst, const AM_MEDIA_TYPE& src) {
  *dst = src;
  if (src.cbFormat > 0 && src.pbFormat) {
    dst->pbFormat = static_cast<BYTE*>(::CoTaskMemAlloc(src.cbFormat));
    if (dst->pbFormat) {
      std::memcpy(dst->pbFormat, src.pbFormat, src.cbFormat);
    } else {
      dst->cbFormat = 0;
    }
  } else {
    dst->pbFormat = nullptr;
    dst->cbFormat = 0;
  }
}

class SinglePinEnum final : public IEnumPins {
 public:
  explicit SinglePinEnum(IPin* pin, ULONG pos = 0) : pin_(pin), pos_(pos) {
    if (pin_) pin_->AddRef();
  }
  ~SinglePinEnum() {
    if (pin_) pin_->Release();
  }

  STDMETHODIMP QueryInterface(REFIID riid, void** ppv) override {
    if (!ppv) return E_POINTER;
    if (riid == IID_IUnknown || riid == IID_IEnumPins) {
      *ppv = static_cast<IEnumPins*>(this);
      AddRef();
      return S_OK;
    }
    *ppv = nullptr;
    return E_NOINTERFACE;
  }
  STDMETHODIMP_(ULONG) AddRef() override { return ++ref_; }
  STDMETHODIMP_(ULONG) Release() override {
    const ULONG c = --ref_;
    if (c == 0) delete this;
    return c;
  }

  STDMETHODIMP Next(ULONG cPins, IPin** ppPins, ULONG* pcFetched) override {
    if (!ppPins) return E_POINTER;
    ULONG fetched = 0;
    if (cPins > 0 && pos_ == 0 && pin_) {
      pin_->AddRef();
      ppPins[0] = pin_;
      pos_ = 1;
      fetched = 1;
    }
    if (pcFetched) *pcFetched = fetched;
    return fetched == cPins ? S_OK : S_FALSE;
  }
  STDMETHODIMP Skip(ULONG cPins) override {
    pos_ = (pos_ + cPins > 1) ? 1 : pos_ + cPins;
    return pos_ <= 1 ? S_OK : S_FALSE;
  }
  STDMETHODIMP Reset() override {
    pos_ = 0;
    return S_OK;
  }
  STDMETHODIMP Clone(IEnumPins** ppEnum) override {
    if (!ppEnum) return E_POINTER;
    *ppEnum = new SinglePinEnum(pin_, pos_);
    return S_OK;
  }

 private:
  std::atomic<ULONG> ref_{1};
  IPin* pin_ = nullptr;
  ULONG pos_ = 0;
};

class MediaTypeEnum final : public IEnumMediaTypes {
 public:
  MediaTypeEnum(const AM_MEDIA_TYPE& nv12, const AM_MEDIA_TYPE& yuy2, ULONG pos = 0)
      : pos_(pos) {
    CopyMediaType(&types_[0], nv12);
    CopyMediaType(&types_[1], yuy2);
  }
  ~MediaTypeEnum() {
    for (auto& mt : types_) {
      if (mt.pbFormat) ::CoTaskMemFree(mt.pbFormat);
    }
  }

  STDMETHODIMP QueryInterface(REFIID riid, void** ppv) override {
    if (!ppv) return E_POINTER;
    if (riid == IID_IUnknown || riid == IID_IEnumMediaTypes) {
      *ppv = static_cast<IEnumMediaTypes*>(this);
      AddRef();
      return S_OK;
    }
    *ppv = nullptr;
    return E_NOINTERFACE;
  }
  STDMETHODIMP_(ULONG) AddRef() override { return ++ref_; }
  STDMETHODIMP_(ULONG) Release() override {
    const ULONG c = --ref_;
    if (c == 0) delete this;
    return c;
  }
  STDMETHODIMP Next(ULONG cMediaTypes, AM_MEDIA_TYPE** ppMediaTypes, ULONG* pcFetched) override {
    if (!ppMediaTypes) return E_POINTER;
    ULONG fetched = 0;
    while (fetched < cMediaTypes && pos_ < 2) {
      AM_MEDIA_TYPE* mt = AllocMediaType();
      if (!mt) return E_OUTOFMEMORY;
      CopyMediaType(mt, types_[pos_]);
      ppMediaTypes[fetched++] = mt;
      ++pos_;
    }
    if (pcFetched) *pcFetched = fetched;
    return fetched == cMediaTypes ? S_OK : S_FALSE;
  }
  STDMETHODIMP Skip(ULONG cMediaTypes) override {
    pos_ = (pos_ + cMediaTypes > 2) ? 2 : pos_ + cMediaTypes;
    return pos_ <= 2 ? S_OK : S_FALSE;
  }
  STDMETHODIMP Reset() override {
    pos_ = 0;
    return S_OK;
  }
  STDMETHODIMP Clone(IEnumMediaTypes** ppEnum) override {
    if (!ppEnum) return E_POINTER;
    *ppEnum = new MediaTypeEnum(types_[0], types_[1], pos_);
    return S_OK;
  }

 private:
  std::atomic<ULONG> ref_{1};
  AM_MEDIA_TYPE types_[2]{};
  ULONG pos_ = 0;
};

class ReplikaClassFactory final : public IClassFactory {
 public:
  ReplikaClassFactory() { ++g_dll_objects; }
  ~ReplikaClassFactory() { --g_dll_objects; }

  STDMETHODIMP QueryInterface(REFIID riid, void** ppv) override {
    if (!ppv) return E_POINTER;
    if (riid == IID_IUnknown || riid == IID_IClassFactory) {
      *ppv = static_cast<IClassFactory*>(this);
      AddRef();
      return S_OK;
    }
    *ppv = nullptr;
    return E_NOINTERFACE;
  }
  STDMETHODIMP_(ULONG) AddRef() override { return ++ref_; }
  STDMETHODIMP_(ULONG) Release() override {
    const ULONG c = --ref_;
    if (c == 0) delete this;
    return c;
  }
  STDMETHODIMP CreateInstance(IUnknown* pUnkOuter, REFIID riid, void** ppv) override {
    if (pUnkOuter) return CLASS_E_NOAGGREGATION;
    auto* filter = new ReplikaVirtualCameraFilter();
    HRESULT hr = filter->QueryInterface(riid, ppv);
    filter->Release();
    return hr;
  }
  STDMETHODIMP LockServer(BOOL fLock) override {
    if (fLock) ++g_dll_objects;
    else --g_dll_objects;
    return S_OK;
  }

 private:
  std::atomic<ULONG> ref_{1};
};

} // namespace

// ---------------------- ReplikaVirtualCameraFilter ----------------------

ReplikaVirtualCameraFilter::ReplikaVirtualCameraFilter() {
  ++g_dll_objects;
  pin_ = new ReplikaSourcePin(this);
}

ReplikaVirtualCameraFilter::~ReplikaVirtualCameraFilter() {
  Stop();
  if (clock_) clock_->Release();
  if (pin_) pin_->Release();
  --g_dll_objects;
}

STDMETHODIMP ReplikaVirtualCameraFilter::QueryInterface(REFIID riid, void** ppv) {
  if (!ppv) return E_POINTER;
  if (riid == IID_IUnknown || riid == IID_IPersist || riid == IID_IMediaFilter ||
      riid == IID_IBaseFilter) {
    *ppv = static_cast<IBaseFilter*>(this);
    AddRef();
    return S_OK;
  }
  *ppv = nullptr;
  return E_NOINTERFACE;
}

STDMETHODIMP_(ULONG) ReplikaVirtualCameraFilter::AddRef() { return ++ref_count_; }

STDMETHODIMP_(ULONG) ReplikaVirtualCameraFilter::Release() {
  const ULONG c = --ref_count_;
  if (c == 0) delete this;
  return c;
}

STDMETHODIMP ReplikaVirtualCameraFilter::GetClassID(CLSID* pClassID) {
  if (!pClassID) return E_POINTER;
  *pClassID = CLSID_ReplikaVirtualCamera;
  return S_OK;
}

STDMETHODIMP ReplikaVirtualCameraFilter::Stop() {
  state_ = State_Stopped;
  if (pin_) pin_->StopStreaming();
  return S_OK;
}

STDMETHODIMP ReplikaVirtualCameraFilter::Pause() {
  state_ = State_Paused;
  return S_OK;
}

STDMETHODIMP ReplikaVirtualCameraFilter::Run(REFERENCE_TIME) {
  state_ = State_Running;
  if (pin_) pin_->StartStreaming();
  return S_OK;
}

STDMETHODIMP ReplikaVirtualCameraFilter::GetState(DWORD, FILTER_STATE* State) {
  if (!State) return E_POINTER;
  *State = state_;
  return S_OK;
}

STDMETHODIMP ReplikaVirtualCameraFilter::SetSyncSource(IReferenceClock* pClock) {
  if (clock_) clock_->Release();
  clock_ = pClock;
  if (clock_) clock_->AddRef();
  return S_OK;
}

STDMETHODIMP ReplikaVirtualCameraFilter::GetSyncSource(IReferenceClock** pClock) {
  if (!pClock) return E_POINTER;
  *pClock = clock_;
  if (clock_) clock_->AddRef();
  return S_OK;
}

STDMETHODIMP ReplikaVirtualCameraFilter::EnumPins(IEnumPins** ppEnum) {
  if (!ppEnum) return E_POINTER;
  *ppEnum = new SinglePinEnum(pin_);
  return S_OK;
}

STDMETHODIMP ReplikaVirtualCameraFilter::FindPin(LPCWSTR Id, IPin** ppPin) {
  if (!ppPin) return E_POINTER;
  if (Id && std::wcscmp(Id, L"Capture") == 0 && pin_) {
    pin_->AddRef();
    *ppPin = pin_;
    return S_OK;
  }
  *ppPin = nullptr;
  return VFW_E_NOT_FOUND;
}

STDMETHODIMP ReplikaVirtualCameraFilter::QueryFilterInfo(FILTER_INFO* pInfo) {
  if (!pInfo) return E_POINTER;
  std::wcsncpy(pInfo->achName, filter_name_, MAX_FILTER_NAME - 1);
  pInfo->achName[MAX_FILTER_NAME - 1] = L'\0';
  pInfo->pGraph = graph_;
  if (graph_) graph_->AddRef();
  return S_OK;
}

STDMETHODIMP ReplikaVirtualCameraFilter::JoinFilterGraph(IFilterGraph* pGraph, LPCWSTR pName) {
  graph_ = pGraph;
  if (pName) {
    std::wcsncpy(filter_name_, pName, 127);
    filter_name_[127] = L'\0';
  }
  return S_OK;
}

STDMETHODIMP ReplikaVirtualCameraFilter::QueryVendorInfo(LPWSTR* pVendorInfo) {
  if (!pVendorInfo) return E_POINTER;
  constexpr wchar_t vendor[] = L"Replika";
  auto* out = static_cast<LPWSTR>(::CoTaskMemAlloc(sizeof(vendor)));
  if (!out) return E_OUTOFMEMORY;
  std::memcpy(out, vendor, sizeof(vendor));
  *pVendorInfo = out;
  return S_OK;
}

// ---------------------- ReplikaSourcePin ----------------------

ReplikaSourcePin::ReplikaSourcePin(ReplikaVirtualCameraFilter* filter) : filter_(filter) {}

ReplikaSourcePin::~ReplikaSourcePin() {
  StopStreaming();
  Disconnect();
}

void ReplikaSourcePin::BuildMediaType(AM_MEDIA_TYPE* pmt, OutputSubtype subtype) const {
  std::memset(pmt, 0, sizeof(AM_MEDIA_TYPE));
  pmt->majortype = MEDIATYPE_Video;
  pmt->subtype = (subtype == OutputSubtype::Nv12) ? MEDIASUBTYPE_NV12 : MEDIASUBTYPE_YUY2;
  pmt->bFixedSizeSamples = TRUE;
  pmt->bTemporalCompression = FALSE;
  pmt->lSampleSize = static_cast<ULONG>(
      subtype == OutputSubtype::Nv12 ? Nv12Size(width_, height_) : Yuy2Size(width_, height_));
  pmt->formattype = FORMAT_VideoInfo;
  pmt->cbFormat = sizeof(VIDEOINFOHEADER);
  auto* vih = static_cast<VIDEOINFOHEADER*>(::CoTaskMemAlloc(sizeof(VIDEOINFOHEADER)));
  if (!vih) {
    pmt->cbFormat = 0;
    pmt->pbFormat = nullptr;
    return;
  }
  std::memset(vih, 0, sizeof(VIDEOINFOHEADER));
  vih->AvgTimePerFrame = 10000000LL / static_cast<LONGLONG>(fps_ > 0 ? fps_ : kDefaultFps);
  vih->bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
  vih->bmiHeader.biWidth = static_cast<LONG>(width_);
  vih->bmiHeader.biHeight = static_cast<LONG>(height_);
  vih->bmiHeader.biPlanes = 1;
  vih->bmiHeader.biBitCount = (subtype == OutputSubtype::Nv12) ? 12 : 16;
  vih->bmiHeader.biCompression =
      (subtype == OutputSubtype::Nv12) ? MAKEFOURCC('N', 'V', '1', '2') : MAKEFOURCC('Y', 'U', 'Y', '2');
  vih->bmiHeader.biSizeImage = pmt->lSampleSize;
  pmt->pbFormat = reinterpret_cast<BYTE*>(vih);
}

void ReplikaSourcePin::StartStreaming() {
  if (streaming_.exchange(true)) return;
  worker_ = std::thread(&ReplikaSourcePin::StreamLoop, this);
}

void ReplikaSourcePin::StopStreaming() {
  if (!streaming_.exchange(false)) return;
  if (worker_.joinable()) {
    worker_.join();
  }
  shm_.Close();
}

void ReplikaSourcePin::StreamLoop() {
  std::vector<uint8_t> nv12_buf;
  std::vector<uint8_t> yuy2_buf;
  const auto frame_period = std::chrono::microseconds(1000000 / (fps_ > 0 ? fps_ : kDefaultFps));
  const REFERENCE_TIME frame_step_100ns = 10000000LL / (fps_ > 0 ? fps_ : kDefaultFps);
  REFERENCE_TIME pts = 0;

  while (streaming_.load(std::memory_order_acquire)) {
    const auto tick_start = std::chrono::steady_clock::now();

    if (mem_input_pin_ && allocator_) {
      IMediaSample* sample = nullptr;
      if (SUCCEEDED(allocator_->GetBuffer(&sample, nullptr, nullptr, 0)) && sample) {
        BYTE* dst = nullptr;
        if (SUCCEEDED(sample->GetPointer(&dst)) && dst) {
          uint64_t seq = 0;
          if (!shm_.ReadLatestNv12(width_, height_, nv12_buf, seq)) {
            ShmReader::FillStandbyNv12(width_, height_, nv12_buf);
          }

          bool copied = false;
          if (active_subtype_ == OutputSubtype::Nv12) {
            const long len = static_cast<long>(nv12_buf.size());
            if (sample->GetSize() >= len) {
              std::memcpy(dst, nv12_buf.data(), static_cast<size_t>(len));
              sample->SetActualDataLength(len);
              copied = true;
            }
          } else {
            const size_t yuy2_len = Yuy2Size(width_, height_);
            yuy2_buf.resize(yuy2_len);
            if (ConvertNv12ToYuy2(nv12_buf.data(), width_, height_, yuy2_buf.data()) &&
                sample->GetSize() >= static_cast<long>(yuy2_len)) {
              std::memcpy(dst, yuy2_buf.data(), yuy2_len);
              sample->SetActualDataLength(static_cast<long>(yuy2_len));
              copied = true;
            }
          }

          if (copied) {
            REFERENCE_TIME end = pts + frame_step_100ns;
            sample->SetTime(&pts, &end);
            sample->SetSyncPoint(TRUE);
            pts = end;
            mem_input_pin_->Receive(sample);
          }
        }
        sample->Release();
      }
    }

    const auto elapsed = std::chrono::steady_clock::now() - tick_start;
    if (elapsed < frame_period) {
      std::this_thread::sleep_for(frame_period - elapsed);
    }
  }
}

STDMETHODIMP ReplikaSourcePin::QueryInterface(REFIID riid, void** ppv) {
  if (!ppv) return E_POINTER;
  if (riid == IID_IUnknown || riid == IID_IPin) {
    *ppv = static_cast<IPin*>(this);
  } else if (riid == IID_IAMStreamConfig) {
    *ppv = static_cast<IAMStreamConfig*>(this);
  } else if (riid == IID_IKsPropertySet) {
    *ppv = static_cast<IKsPropertySet*>(this);
  } else {
    *ppv = nullptr;
    return E_NOINTERFACE;
  }
  AddRef();
  return S_OK;
}

STDMETHODIMP_(ULONG) ReplikaSourcePin::AddRef() { return ++ref_count_; }

STDMETHODIMP_(ULONG) ReplikaSourcePin::Release() {
  const ULONG c = --ref_count_;
  if (c == 0) delete this;
  return c;
}

STDMETHODIMP ReplikaSourcePin::Connect(IPin* pReceivePin, const AM_MEDIA_TYPE* pmt) {
  if (!pReceivePin) return E_POINTER;
  if (connected_pin_) return VFW_E_ALREADY_CONNECTED;

  OutputSubtype chosen = active_subtype_;
  if (pmt && pmt->subtype == MEDIASUBTYPE_YUY2) {
    chosen = OutputSubtype::Yuy2;
  } else if (pmt && pmt->subtype == MEDIASUBTYPE_NV12) {
    chosen = OutputSubtype::Nv12;
  }

  AM_MEDIA_TYPE mt{};
  BuildMediaType(&mt, chosen);
  HRESULT hr = pReceivePin->ReceiveConnection(this, &mt);
  if (FAILED(hr) && !pmt) {
    if (mt.pbFormat) ::CoTaskMemFree(mt.pbFormat);
    chosen = (chosen == OutputSubtype::Nv12) ? OutputSubtype::Yuy2 : OutputSubtype::Nv12;
    BuildMediaType(&mt, chosen);
    hr = pReceivePin->ReceiveConnection(this, &mt);
  }

  if (SUCCEEDED(hr)) {
    active_subtype_ = chosen;
    connected_pin_ = pReceivePin;
    connected_pin_->AddRef();
    if (SUCCEEDED(pReceivePin->QueryInterface(IID_IMemInputPin, reinterpret_cast<void**>(&mem_input_pin_)))) {
      if (SUCCEEDED(mem_input_pin_->GetAllocator(&allocator_)) && allocator_) {
        ALLOCATOR_PROPERTIES req{};
        req.cBuffers = 2;
        req.cbBuffer = static_cast<long>(mt.lSampleSize);
        req.cbAlign = 16;
        ALLOCATOR_PROPERTIES actual{};
        allocator_->SetProperties(&req, &actual);
        mem_input_pin_->NotifyAllocator(allocator_, FALSE);
        allocator_->Commit();
      }
    }
  }
  if (mt.pbFormat) ::CoTaskMemFree(mt.pbFormat);
  return hr;
}

STDMETHODIMP ReplikaSourcePin::ReceiveConnection(IPin*, const AM_MEDIA_TYPE*) {
  return E_UNEXPECTED;
}

STDMETHODIMP ReplikaSourcePin::Disconnect() {
  StopStreaming();
  if (allocator_) {
    allocator_->Decommit();
    allocator_->Release();
    allocator_ = nullptr;
  }
  if (mem_input_pin_) {
    mem_input_pin_->Release();
    mem_input_pin_ = nullptr;
  }
  if (connected_pin_) {
    connected_pin_->Release();
    connected_pin_ = nullptr;
  }
  return S_OK;
}

STDMETHODIMP ReplikaSourcePin::ConnectedTo(IPin** pPin) {
  if (!pPin) return E_POINTER;
  *pPin = connected_pin_;
  if (!connected_pin_) return VFW_E_NOT_CONNECTED;
  connected_pin_->AddRef();
  return S_OK;
}

STDMETHODIMP ReplikaSourcePin::ConnectionMediaType(AM_MEDIA_TYPE* pmt) {
  if (!pmt) return E_POINTER;
  if (!connected_pin_) return VFW_E_NOT_CONNECTED;
  BuildMediaType(pmt, active_subtype_);
  return S_OK;
}

STDMETHODIMP ReplikaSourcePin::QueryPinInfo(PIN_INFO* pInfo) {
  if (!pInfo) return E_POINTER;
  pInfo->pFilter = filter_;
  if (filter_) filter_->AddRef();
  pInfo->dir = PINDIR_OUTPUT;
  std::wcscpy(pInfo->achName, L"Capture");
  return S_OK;
}

STDMETHODIMP ReplikaSourcePin::QueryDirection(PIN_DIRECTION* pPinDir) {
  if (!pPinDir) return E_POINTER;
  *pPinDir = PINDIR_OUTPUT;
  return S_OK;
}

STDMETHODIMP ReplikaSourcePin::QueryId(LPWSTR* Id) {
  if (!Id) return E_POINTER;
  constexpr wchar_t kId[] = L"Capture";
  auto* out = static_cast<LPWSTR>(::CoTaskMemAlloc(sizeof(kId)));
  if (!out) return E_OUTOFMEMORY;
  std::memcpy(out, kId, sizeof(kId));
  *Id = out;
  return S_OK;
}

STDMETHODIMP ReplikaSourcePin::QueryAccept(const AM_MEDIA_TYPE* pmt) {
  if (!pmt || pmt->majortype != MEDIATYPE_Video) return S_FALSE;
  if (pmt->subtype == MEDIASUBTYPE_NV12 || pmt->subtype == MEDIASUBTYPE_YUY2) {
    return S_OK;
  }
  return S_FALSE;
}

STDMETHODIMP ReplikaSourcePin::EnumMediaTypes(IEnumMediaTypes** ppEnum) {
  if (!ppEnum) return E_POINTER;
  AM_MEDIA_TYPE nv12{};
  AM_MEDIA_TYPE yuy2{};
  BuildMediaType(&nv12, OutputSubtype::Nv12);
  BuildMediaType(&yuy2, OutputSubtype::Yuy2);
  *ppEnum = new MediaTypeEnum(nv12, yuy2);
  if (nv12.pbFormat) ::CoTaskMemFree(nv12.pbFormat);
  if (yuy2.pbFormat) ::CoTaskMemFree(yuy2.pbFormat);
  return S_OK;
}

STDMETHODIMP ReplikaSourcePin::QueryInternalConnections(IPin**, ULONG*) { return E_NOTIMPL; }
STDMETHODIMP ReplikaSourcePin::EndOfStream() { return S_OK; }
STDMETHODIMP ReplikaSourcePin::BeginFlush() { return S_OK; }
STDMETHODIMP ReplikaSourcePin::EndFlush() { return S_OK; }
STDMETHODIMP ReplikaSourcePin::NewSegment(REFERENCE_TIME, REFERENCE_TIME, double) { return S_OK; }

STDMETHODIMP ReplikaSourcePin::SetFormat(AM_MEDIA_TYPE* pmt) {
  if (!pmt) return E_POINTER;
  if (pmt->subtype == MEDIASUBTYPE_YUY2) {
    active_subtype_ = OutputSubtype::Yuy2;
    return S_OK;
  }
  if (pmt->subtype == MEDIASUBTYPE_NV12) {
    active_subtype_ = OutputSubtype::Nv12;
    return S_OK;
  }
  return E_INVALIDARG;
}

STDMETHODIMP ReplikaSourcePin::GetFormat(AM_MEDIA_TYPE** ppmt) {
  if (!ppmt) return E_POINTER;
  *ppmt = AllocMediaType();
  if (!*ppmt) return E_OUTOFMEMORY;
  BuildMediaType(*ppmt, active_subtype_);
  return S_OK;
}

STDMETHODIMP ReplikaSourcePin::GetNumberOfCapabilities(int* piCount, int* piSize) {
  if (!piCount || !piSize) return E_POINTER;
  *piCount = 2;
  *piSize = sizeof(VIDEO_STREAM_CONFIG_CAPS);
  return S_OK;
}

STDMETHODIMP ReplikaSourcePin::GetStreamCaps(int iIndex, AM_MEDIA_TYPE** ppmt, BYTE* pSCC) {
  if (!ppmt || !pSCC) return E_POINTER;
  if (iIndex < 0 || iIndex >= 2) return S_FALSE;
  const OutputSubtype sub = (iIndex == 0) ? OutputSubtype::Nv12 : OutputSubtype::Yuy2;
  *ppmt = AllocMediaType();
  if (!*ppmt) return E_OUTOFMEMORY;
  BuildMediaType(*ppmt, sub);

  auto* caps = reinterpret_cast<VIDEO_STREAM_CONFIG_CAPS*>(pSCC);
  std::memset(caps, 0, sizeof(VIDEO_STREAM_CONFIG_CAPS));
  caps->guid = FORMAT_VideoInfo;
  caps->InputSize = {static_cast<LONG>(width_), static_cast<LONG>(height_)};
  caps->MinOutputSize = caps->InputSize;
  caps->MaxOutputSize = caps->InputSize;
  caps->MinFrameInterval = 10000000LL / 60;
  caps->MaxFrameInterval = 10000000LL / 15;
  return S_OK;
}

STDMETHODIMP ReplikaSourcePin::Set(REFGUID, DWORD, LPVOID, DWORD, LPVOID, DWORD) {
  return E_NOTIMPL;
}

STDMETHODIMP ReplikaSourcePin::Get(
    REFGUID guidPropSet,
    DWORD dwPropID,
    LPVOID,
    DWORD,
    LPVOID pPropData,
    DWORD cbPropData,
    DWORD* pcbReturned) {
  if (guidPropSet != AMPROPSETID_Pin || dwPropID != AMPROPERTY_PIN_CATEGORY) {
    return E_PROP_SET_UNSUPPORTED;
  }
  if (pcbReturned) *pcbReturned = sizeof(GUID);
  if (!pPropData) return S_OK;
  if (cbPropData < sizeof(GUID)) return E_UNEXPECTED;
  *static_cast<GUID*>(pPropData) = PIN_CATEGORY_CAPTURE;
  return S_OK;
}

STDMETHODIMP ReplikaSourcePin::QuerySupported(REFGUID guidPropSet, DWORD dwPropID, DWORD* pTypeSupport) {
  if (guidPropSet == AMPROPSETID_Pin && dwPropID == AMPROPERTY_PIN_CATEGORY) {
    if (pTypeSupport) *pTypeSupport = KSPROPERTY_SUPPORT_GET;
    return S_OK;
  }
  return E_PROP_SET_UNSUPPORTED;
}

} // namespace replika::vcam

// ---------------------- COM DLL Entry Points ----------------------

BOOL APIENTRY DllMain(HMODULE hModule, DWORD reason, LPVOID) {
  if (reason == DLL_PROCESS_ATTACH) {
    replika::vcam::g_module = hModule;
    ::DisableThreadLibraryCalls(hModule);
  }
  return TRUE;
}

STDAPI DllCanUnloadNow() {
  return replika::vcam::g_dll_objects.load() == 0 ? S_OK : S_FALSE;
}

STDAPI DllGetClassObject(REFCLSID rclsid, REFIID riid, LPVOID* ppv) {
  if (rclsid != replika::vcam::CLSID_ReplikaVirtualCamera) {
    return CLASS_E_CLASSNOTAVAILABLE;
  }
  auto* factory = new replika::vcam::ReplikaClassFactory();
  HRESULT hr = factory->QueryInterface(riid, ppv);
  factory->Release();
  return hr;
}

STDAPI DllRegisterServer() {
  wchar_t module_path[MAX_PATH] = {};
  if (::GetModuleFileNameW(replika::vcam::g_module, module_path, MAX_PATH) == 0) {
    return HRESULT_FROM_WIN32(::GetLastError());
  }

  // Register COM InprocServer32 & Replika virtual camera marker key for Rust diagnostics.
  LPOLESTR clsid_str = nullptr;
  HRESULT hr = ::StringFromCLSID(replika::vcam::CLSID_ReplikaVirtualCamera, &clsid_str);
  if (FAILED(hr)) return hr;

  wchar_t key_path[256] = {};
  std::swprintf(key_path, 256, L"Software\\Classes\\CLSID\\%ls\\InprocServer32", clsid_str);
  ::CoTaskMemFree(clsid_str);

  HKEY hkey = nullptr;
  if (::RegCreateKeyExW(HKEY_CURRENT_USER, key_path, 0, nullptr, 0, KEY_WRITE, nullptr, &hkey, nullptr) == ERROR_SUCCESS) {
    ::RegSetValueExW(hkey, nullptr, 0, REG_SZ, reinterpret_cast<const BYTE*>(module_path),
                     static_cast<DWORD>((std::wcslen(module_path) + 1) * sizeof(wchar_t)));
    constexpr wchar_t model[] = L"Both";
    ::RegSetValueExW(hkey, L"ThreadingModel", 0, REG_SZ, reinterpret_cast<const BYTE*>(model), sizeof(model));
    ::RegCloseKey(hkey);
  }

  // Register under DirectShow Video Input Device Category (`CLSID_VideoInputDeviceCategory`).
  IFilterMapper2* mapper = nullptr;
  if (SUCCEEDED(::CoCreateInstance(CLSID_FilterMapper2, nullptr, CLSCTX_INPROC_SERVER,
                                   IID_IFilterMapper2, reinterpret_cast<void**>(&mapper))) && mapper) {
    REGPINTYPES pin_types[2] = {
        {&MEDIATYPE_Video, &MEDIASUBTYPE_NV12},
        {&MEDIATYPE_Video, &MEDIASUBTYPE_YUY2},
    };
    REGFILTERPINS2 pin_reg{};
    pin_reg.dwFlags = REG_PINFLAG_B_OUTPUT;
    pin_reg.cInstances = 1;
    pin_reg.nMediaTypes = 2;
    pin_reg.lpMediaType = pin_types;
    pin_reg.clsPinCategory = &PIN_CATEGORY_CAPTURE;

    REGFILTER2 rf2{};
    rf2.dwVersion = 2;
    rf2.dwMerit = MERIT_DO_NOT_USE;
    rf2.cPins2 = 1;
    rf2.rgPins2 = &pin_reg;

    mapper->RegisterFilter(
        replika::vcam::CLSID_ReplikaVirtualCamera,
        replika::vcam::kFriendlyCameraName,
        nullptr,
        &CLSID_VideoInputDeviceCategory,
        replika::vcam::kFriendlyCameraName,
        &rf2);
    mapper->Release();
  }

  HKEY marker = nullptr;
  if (::RegCreateKeyExW(HKEY_CURRENT_USER, replika::vcam::kRegistryMarkerPath, 0, nullptr, 0,
                        KEY_WRITE, nullptr, &marker, nullptr) == ERROR_SUCCESS) {
    ::RegSetValueExW(marker, L"DeviceName", 0, REG_SZ,
                     reinterpret_cast<const BYTE*>(replika::vcam::kFriendlyCameraName),
                     sizeof(replika::vcam::kFriendlyCameraName));
    ::RegCloseKey(marker);
  }
  return S_OK;
}

STDAPI DllUnregisterServer() {
  IFilterMapper2* mapper = nullptr;
  if (SUCCEEDED(::CoCreateInstance(CLSID_FilterMapper2, nullptr, CLSCTX_INPROC_SERVER,
                                   IID_IFilterMapper2, reinterpret_cast<void**>(&mapper))) && mapper) {
    mapper->UnregisterFilter(&CLSID_VideoInputDeviceCategory, replika::vcam::kFriendlyCameraName,
                             replika::vcam::CLSID_ReplikaVirtualCamera);
    mapper->Release();
  }
  LPOLESTR clsid_str = nullptr;
  if (SUCCEEDED(::StringFromCLSID(replika::vcam::CLSID_ReplikaVirtualCamera, &clsid_str)) && clsid_str) {
    wchar_t clsid_key[256] = {};
    std::swprintf(clsid_key, 256, L"Software\\Classes\\CLSID\\%ls", clsid_str);
    ::CoTaskMemFree(clsid_str);
    ::RegDeleteTreeW(HKEY_CURRENT_USER, clsid_key);
  }
  ::RegDeleteTreeW(HKEY_CURRENT_USER, replika::vcam::kRegistryMarkerPath);
  return S_OK;
}
